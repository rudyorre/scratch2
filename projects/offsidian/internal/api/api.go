package api

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/rudyorre/offsidian/internal/auth"
	"github.com/rudyorre/offsidian/internal/git"
	"github.com/rudyorre/offsidian/internal/index"
	"github.com/rudyorre/offsidian/internal/vault"
)

const maxNoteBodyBytes int64 = 16 << 20 // 16 MiB

// Server wires the HTTP API contract, authentication middleware, and embedded SPA UI.
type Server struct {
	vault   *vault.Vault
	index   *index.Index
	auth    *auth.Manager
	git     *git.Client
	ui      http.Handler
	handler http.Handler
}

// New constructs a Server implementing docs/API_CONTRACT.md.
func New(v *vault.Vault, idx *index.Index, authMgr *auth.Manager, gitClient *git.Client, uiHandler http.Handler) *Server {
	s := &Server{
		vault: v,
		index: idx,
		auth:  authMgr,
		git:   gitClient,
		ui:    uiHandler,
	}

	mux := http.NewServeMux()

	// Health & Auth
	mux.HandleFunc("GET /api/health", s.handleHealth)
	mux.HandleFunc("GET /api/auth/status", s.auth.HandleStatus)
	mux.HandleFunc("GET /api/auth/google/login", s.auth.HandleGoogleLogin)
	mux.HandleFunc("GET /api/auth/google/callback", s.auth.HandleGoogleCallback)
	mux.HandleFunc("POST /api/auth/pin", s.auth.HandlePINLogin)
	mux.HandleFunc("POST /api/auth/logout", s.auth.HandleLogout)

	// Vault Config & Tree
	mux.HandleFunc("GET /api/config", s.handleConfig)
	mux.HandleFunc("GET /api/tree", s.handleTree)

	// Notes & Folders
	mux.HandleFunc("GET /api/note", s.handleGetNote)
	mux.HandleFunc("PUT /api/note", s.handlePutNote)
	mux.HandleFunc("DELETE /api/note", s.handleDeleteNote)
	mux.HandleFunc("POST /api/note/rename", s.handleRenameNote)
	mux.HandleFunc("POST /api/folder", s.handleCreateFolder)
	mux.HandleFunc("POST /api/daily-note", s.handleDailyNote)
	mux.HandleFunc("PUT /api/daily-note/config", s.handlePutDailyNoteConfig)

	// Assets
	mux.HandleFunc("GET /api/asset", s.handleGetAsset)
	mux.HandleFunc("POST /api/asset", s.handlePostAsset)

	// Search, Quick Switcher, Tags & Resolution
	mux.HandleFunc("GET /api/files", s.handleFiles)
	mux.HandleFunc("GET /api/search", s.handleSearch)
	mux.HandleFunc("GET /api/tags", s.handleTags)
	mux.HandleFunc("GET /api/resolve", s.handleResolve)

	// Git Sync
	mux.HandleFunc("GET /api/git/status", s.handleGitStatus)
	mux.HandleFunc("POST /api/git/pull", s.handleGitPull)
	mux.HandleFunc("POST /api/git/sync", s.handleGitSync)

	// Unknown API routes return JSON 404; non-API routes fall through to embedded SPA UI.
	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		writeError(w, http.StatusNotFound, "not found", "not_found")
	})
	if uiHandler != nil {
		mux.Handle("/", uiHandler)
	} else {
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			http.NotFound(w, r)
		})
	}

	s.handler = auth.SecurityHeaders(s.auth.RequireAPIAuth(mux))
	return s
}

// ServeHTTP satisfies http.Handler.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.handler.ServeHTTP(w, r)
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleConfig(w http.ResponseWriter, r *http.Request) {
	cfg := s.vault.ReadConfig()
	writeJSON(w, http.StatusOK, struct {
		vault.Config
		GitEnabled bool `json:"gitEnabled"`
	}{
		Config:     cfg,
		GitEnabled: s.git != nil && s.git.Enabled(),
	})
}

func (s *Server) handleTree(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.index.Tree())
}

func (s *Server) handleGetNote(w http.ResponseWriter, r *http.Request) {
	rel := r.URL.Query().Get("path")
	note, err := s.vault.ReadNote(rel)
	if err != nil {
		writeVaultError(w, err)
		return
	}

	meta := s.index.NoteMeta(note.Path, note.Content)
	writeJSON(w, http.StatusOK, map[string]any{
		"path":         note.Path,
		"name":         note.Name,
		"content":      note.Content,
		"etag":         note.ETag,
		"mtime":        note.Mtime.Format(time.RFC3339),
		"size":         note.Size,
		"isExcalidraw": meta.IsExcalidraw,
		"frontmatter":  meta.Frontmatter,
		"headings":     meta.Headings,
		"links":        meta.Links,
		"backlinks":    meta.Backlinks,
		"tags":         meta.Tags,
	})
}

func (s *Server) handlePutNote(w http.ResponseWriter, r *http.Request) {
	rel := r.URL.Query().Get("path")
	r.Body = http.MaxBytesReader(w, r.Body, maxNoteBodyBytes)

	var req struct {
		Content string `json:"content"`
		ETag    string `json:"etag"`
		Force   bool   `json:"force"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeError(w, http.StatusRequestEntityTooLarge, "note exceeds maximum size", "too_large")
			return
		}
		writeError(w, http.StatusBadRequest, "invalid json body", "bad_request")
		return
	}

	res, err := s.vault.WriteNote(rel, req.Content, req.ETag, req.Force)
	if err != nil {
		var conflict *vault.ConflictError
		if errors.As(err, &conflict) {
			mtimeStr := ""
			if !conflict.CurrentMtime.IsZero() {
				mtimeStr = conflict.CurrentMtime.Format(time.RFC3339)
			}
			writeJSON(w, http.StatusConflict, map[string]any{
				"error":        "note modified externally",
				"code":         "conflict",
				"currentEtag":  conflict.CurrentETag,
				"currentMtime": mtimeStr,
			})
			return
		}
		writeVaultError(w, err)
		return
	}

	_ = s.index.UpdateNote(res.Path)

	status := http.StatusOK
	if res.Created {
		status = http.StatusCreated
	}
	writeJSON(w, status, map[string]any{
		"path":  res.Path,
		"etag":  res.ETag,
		"mtime": res.Mtime.Format(time.RFC3339),
		"size":  res.Size,
	})
}

func (s *Server) handleRenameNote(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	var req struct {
		From        string `json:"from"`
		To          string `json:"to"`
		UpdateLinks *bool  `json:"updateLinks"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body", "bad_request")
		return
	}

	updateLinks := true
	if req.UpdateLinks != nil {
		updateLinks = *req.UpdateLinks
	}

	updatedFiles, err := s.vault.Rename(req.From, req.To, updateLinks)
	if err != nil {
		writeVaultError(w, err)
		return
	}
	_ = s.index.Rebuild()

	if updatedFiles == nil {
		updatedFiles = []string{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"from":         strings.TrimSuffix(req.From, "/"),
		"to":           strings.TrimSuffix(req.To, "/"),
		"updatedFiles": updatedFiles,
	})
}

func (s *Server) handleDeleteNote(w http.ResponseWriter, r *http.Request) {
	rel := r.URL.Query().Get("path")
	clean, err := vault.ValidatePath(rel)
	if err != nil {
		writeVaultError(w, err)
		return
	}

	trashedTo, err := s.vault.Delete(clean)
	if err != nil {
		writeVaultError(w, err)
		return
	}
	s.index.RemovePath(clean)

	writeJSON(w, http.StatusOK, map[string]string{
		"deleted":   clean,
		"trashedTo": trashedTo,
	})
}

func (s *Server) handleCreateFolder(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	var req struct {
		Path string `json:"path"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body", "bad_request")
		return
	}

	clean, err := s.vault.Mkdir(req.Path)
	if err != nil {
		writeVaultError(w, err)
		return
	}
	s.index.AddDir(clean)

	writeJSON(w, http.StatusCreated, map[string]string{"path": clean})
}

func (s *Server) handleDailyNote(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	var req struct {
		Vault *string `json:"vault"`
		From  string  `json:"from"`
		Date  string  `json:"date"`
		Time  string  `json:"time"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "invalid json body", "bad_request")
		return
	}

	now := time.Now()
	if strings.TrimSpace(req.Date) != "" {
		parsedDate, err := time.Parse("2006-01-02", strings.TrimSpace(req.Date))
		if err != nil {
			writeError(w, http.StatusBadRequest, "invalid date format (expected YYYY-MM-DD)", "bad_request")
			return
		}
		hour, min, sec := now.Hour(), now.Minute(), now.Second()
		if rawTime := strings.TrimSpace(req.Time); rawTime != "" {
			if pt, err := time.Parse("15:04:05", rawTime); err == nil {
				hour, min, sec = pt.Hour(), pt.Minute(), pt.Second()
			} else if pt, err := time.Parse("15:04", rawTime); err == nil {
				hour, min, sec = pt.Hour(), pt.Minute(), 0
			} else {
				writeError(w, http.StatusBadRequest, "invalid time format (expected HH:mm)", "bad_request")
				return
			}
		}
		now = time.Date(parsedDate.Year(), parsedDate.Month(), parsedDate.Day(), hour, min, sec, 0, time.UTC)
	}

	explicitVault := req.Vault != nil
	vaultName := ""
	if explicitVault {
		vaultName = *req.Vault
	}

	res, err := s.vault.EnsureDailyNote(vaultName, req.From, explicitVault, now)
	if err != nil {
		writeVaultError(w, err)
		return
	}
	if res.Created {
		_ = s.index.UpdateNote(res.Path)
	}

	status := http.StatusOK
	if res.Created {
		status = http.StatusCreated
	}
	writeJSON(w, status, res)
}

func (s *Server) handlePutDailyNoteConfig(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	var req struct {
		Vault    string `json:"vault"`
		Folder   string `json:"folder"`
		Format   string `json:"format"`
		Template string `json:"template"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body", "bad_request")
		return
	}

	updated, err := s.vault.SaveDailyNoteConfig(req.Vault, req.Folder, req.Format, req.Template)
	if err != nil {
		writeVaultError(w, err)
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"config":     updated,
		"dailyNotes": s.vault.DailyNoteConfigs(),
	})
}

func (s *Server) handleGetAsset(w http.ResponseWriter, r *http.Request) {
	rel := r.URL.Query().Get("path")
	data, mimeType, modTime, err := s.vault.ReadAsset(rel)
	if err != nil {
		writeVaultError(w, err)
		return
	}

	w.Header().Set("Content-Type", mimeType)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, max-age=60")
	if mimeType == "image/svg+xml" {
		w.Header().Set("Content-Security-Policy", "sandbox")
	}
	http.ServeContent(w, r, rel, modTime, bytes.NewReader(data))
}

func (s *Server) handlePostAsset(w http.ResponseWriter, r *http.Request) {
	rel := r.URL.Query().Get("path")
	ow := r.URL.Query().Get("overwrite")
	overwrite := ow == "1" || strings.EqualFold(ow, "true")

	// Allow reading max+1 byte inside WriteAsset so we accurately return 413.
	r.Body = http.MaxBytesReader(w, r.Body, vault.MaxAssetSize+1024)
	clean, size, err := s.vault.WriteAsset(rel, r.Body, vault.MaxAssetSize, overwrite)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeError(w, http.StatusRequestEntityTooLarge, "asset exceeds 15 MiB limit", "too_large")
			return
		}
		writeVaultError(w, err)
		return
	}
	s.index.UpdateAsset(clean, size, time.Now().UTC())

	writeJSON(w, http.StatusCreated, map[string]any{
		"path": clean,
		"size": size,
	})
}

func (s *Server) handleFiles(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query().Get("q")
	writeJSON(w, http.StatusOK, map[string]any{
		"files": s.index.Files(q),
	})
}

func (s *Server) handleSearch(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query().Get("q")
	tag := r.URL.Query().Get("tag")
	limit := 50
	if raw := r.URL.Query().Get("limit"); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			limit = n
		}
	}
	writeJSON(w, http.StatusOK, s.index.Search(q, tag, limit))
}

func (s *Server) handleTags(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"tags": s.index.Tags(),
	})
}

func (s *Server) handleResolve(w http.ResponseWriter, r *http.Request) {
	target := r.URL.Query().Get("target")
	from := r.URL.Query().Get("from")
	writeJSON(w, http.StatusOK, s.index.Resolve(target, from))
}

func (s *Server) handleGitStatus(w http.ResponseWriter, r *http.Request) {
	if s.git == nil || !s.git.Enabled() {
		writeJSON(w, http.StatusOK, git.Status{Enabled: false, Files: []string{}})
		return
	}
	st, err := s.git.Status(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error(), "git_error")
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (s *Server) handleGitPull(w http.ResponseWriter, r *http.Request) {
	if s.git == nil || !s.git.Enabled() {
		writeError(w, http.StatusBadRequest, "git is not enabled for this vault", "git_disabled")
		return
	}
	res, err := s.git.Pull(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error(), "git_error")
		return
	}
	_ = s.index.Rebuild()
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleGitSync(w http.ResponseWriter, r *http.Request) {
	if s.git == nil || !s.git.Enabled() {
		writeError(w, http.StatusBadRequest, "git is not enabled for this vault", "git_disabled")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	var req struct {
		Message string `json:"message"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "invalid json body", "bad_request")
		return
	}

	res, err := s.git.Sync(r.Context(), req.Message)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error(), "git_error")
		return
	}
	_ = s.index.Rebuild()
	writeJSON(w, http.StatusOK, res)
}

func writeVaultError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, vault.ErrNotFound):
		writeError(w, http.StatusNotFound, "not found", "not_found")
	case errors.Is(err, vault.ErrInvalidPath):
		writeError(w, http.StatusBadRequest, "invalid or disallowed path", "invalid_path")
	case errors.Is(err, vault.ErrUnsupportedMediaType):
		writeError(w, http.StatusUnsupportedMediaType, "unsupported file type", "unsupported_media_type")
	case errors.Is(err, vault.ErrAlreadyExists):
		writeError(w, http.StatusConflict, "target already exists", "already_exists")
	case errors.Is(err, vault.ErrTooLarge):
		writeError(w, http.StatusRequestEntityTooLarge, "asset exceeds 15 MiB limit", "too_large")
	case errors.Is(err, vault.ErrNotEmpty):
		writeError(w, http.StatusBadRequest, "directory is not empty", "dir_not_empty")
	default:
		writeError(w, http.StatusInternalServerError, err.Error(), "internal_error")
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, msg, code string) {
	writeJSON(w, status, map[string]string{
		"error": msg,
		"code":  code,
	})
}
