package api

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/rudyorre/offsidian/internal/auth"
	"github.com/rudyorre/offsidian/internal/git"
	"github.com/rudyorre/offsidian/internal/index"
	"github.com/rudyorre/offsidian/internal/ui"
	"github.com/rudyorre/offsidian/internal/vault"
)

func setupTestServer(t *testing.T, withPIN string) (*Server, string) {
	t.Helper()
	dir := t.TempDir()
	_ = os.MkdirAll(filepath.Join(dir, ".obsidian"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, ".obsidian/app.json"), []byte(`{"vimMode":true,"showLineNumber":true,"alwaysUpdateLinks":true}`), 0o644)
	_ = os.WriteFile(filepath.Join(dir, ".obsidian/appearance.json"), []byte(`{"accentColor":"#de38ff","theme":"moonstone"}`), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "README.md"), []byte("# Home\nSee [[Target]] #obsidian\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "Target.md"), []byte("# Target\nBody text.\n"), 0o644)

	v, err := vault.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = v.Close() })

	idx, err := index.New(v)
	if err != nil {
		t.Fatal(err)
	}

	var pinHash string
	if withPIN != "" {
		pinHash, err = auth.HashPIN(withPIN)
		if err != nil {
			t.Fatal(err)
		}
	}
	authMgr, err := auth.New(auth.Config{
		AllowedEmails: []string{"rudyorre@gmail.com"},
		PinHash:       pinHash,
		SessionSecret: []byte("api-test-session-secret-key-32b!"),
	})
	if err != nil {
		t.Fatal(err)
	}

	srv := New(v, idx, authMgr, git.New(dir), ui.Handler())
	return srv, dir
}

func TestAPIAuthAndCSRFAndSecurityHeaders(t *testing.T) {
	srv, _ := setupTestServer(t, "123456")

	// Health & auth status are unauthenticated.
	rr := httptest.NewRecorder()
	srv.ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "http://vault.test/api/health", nil))
	if rr.Code != http.StatusOK {
		t.Fatalf("health status = %d", rr.Code)
	}
	if rr.Header().Get("X-Frame-Options") != "DENY" ||
		rr.Header().Get("X-Content-Type-Options") != "nosniff" ||
		rr.Header().Get("Referrer-Policy") != "same-origin" {
		t.Errorf("missing security headers: %v", rr.Header())
	}

	// Protected API returns 401 when unauthenticated.
	rr = httptest.NewRecorder()
	srv.ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "http://vault.test/api/tree", nil))
	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("unauthed /api/tree = %d, want 401", rr.Code)
	}

	// Login via PIN.
	loginReq := httptest.NewRequest(http.MethodPost, "http://vault.test/api/auth/pin", strings.NewReader(`{"pin":"123456"}`))
	loginReq.Header.Set("Origin", "http://vault.test")
	rr = httptest.NewRecorder()
	srv.ServeHTTP(rr, loginReq)
	if rr.Code != http.StatusOK {
		t.Fatalf("pin login = %d body=%s", rr.Code, rr.Body.String())
	}
	sessCookie := rr.Result().Cookies()[0]

	// Authenticated GET works.
	treeReq := httptest.NewRequest(http.MethodGet, "http://vault.test/api/tree", nil)
	treeReq.AddCookie(sessCookie)
	rr = httptest.NewRecorder()
	srv.ServeHTTP(rr, treeReq)
	if rr.Code != http.StatusOK {
		t.Fatalf("authed /api/tree = %d", rr.Code)
	}

	// Cross-origin mutating request with session cookie is blocked (403 CSRF).
	csrfReq := httptest.NewRequest(http.MethodPut, "http://vault.test/api/note?path=New.md", strings.NewReader(`{"content":"hi"}`))
	csrfReq.AddCookie(sessCookie)
	csrfReq.Header.Set("Origin", "https://evil.example")
	csrfReq.Header.Set("Sec-Fetch-Site", "cross-site")
	rr = httptest.NewRecorder()
	srv.ServeHTTP(rr, csrfReq)
	if rr.Code != http.StatusForbidden {
		t.Fatalf("CSRF PUT status = %d, want 403", rr.Code)
	}

	// Same-origin mutating request succeeds (201 Created).
	okPut := httptest.NewRequest(http.MethodPut, "http://vault.test/api/note?path=New.md", strings.NewReader(`{"content":"# New\n"}`))
	okPut.AddCookie(sessCookie)
	okPut.Header.Set("Origin", "http://vault.test")
	okPut.Header.Set("Sec-Fetch-Site", "same-origin")
	rr = httptest.NewRecorder()
	srv.ServeHTTP(rr, okPut)
	if rr.Code != http.StatusCreated {
		t.Fatalf("same-origin PUT status = %d body=%s", rr.Code, rr.Body.String())
	}

	// Logout clears cookie.
	logoutReq := httptest.NewRequest(http.MethodPost, "http://vault.test/api/auth/logout", nil)
	logoutReq.AddCookie(sessCookie)
	logoutReq.Header.Set("Origin", "http://vault.test")
	rr = httptest.NewRecorder()
	srv.ServeHTTP(rr, logoutReq)
	if rr.Code != http.StatusOK {
		t.Fatalf("logout status = %d", rr.Code)
	}
}

func TestAPINotesAssetsSearchRenameAndSPA(t *testing.T) {
	srv, _ := setupTestServer(t, "")

	do := func(method, target string, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, "http://127.0.0.1:8087"+target, strings.NewReader(body))
		rr := httptest.NewRecorder()
		srv.ServeHTTP(rr, req)
		return rr
	}

	// Config
	rr := do(http.MethodGet, "/api/config", "")
	if rr.Code != http.StatusOK {
		t.Fatalf("/api/config = %d", rr.Code)
	}
	var cfg map[string]any
	_ = json.Unmarshal(rr.Body.Bytes(), &cfg)
	if cfg["theme"] != "light" || cfg["accentColor"] != "#de38ff" || cfg["gitEnabled"] != false {
		t.Fatalf("unexpected /api/config: %+v", cfg)
	}

	// GET note + backlinks
	rr = do(http.MethodGet, "/api/note?path=Target.md", "")
	if rr.Code != http.StatusOK {
		t.Fatalf("GET Target.md = %d", rr.Code)
	}
	var noteResp struct {
		ETag      string           `json:"etag"`
		Backlinks []index.Backlink `json:"backlinks"`
	}
	_ = json.Unmarshal(rr.Body.Bytes(), &noteResp)
	if noteResp.ETag == "" || len(noteResp.Backlinks) != 1 || noteResp.Backlinks[0].Path != "README.md" {
		t.Fatalf("unexpected Target.md response: %+v", noteResp)
	}

	// PUT conflict (409)
	rr = do(http.MethodPut, "/api/note?path=Target.md", `{"content":"changed","etag":"sha256-stale"}`)
	if rr.Code != http.StatusConflict {
		t.Fatalf("stale PUT = %d, want 409", rr.Code)
	}

	// Path traversal rejected (400)
	if rr := do(http.MethodGet, "/api/note?path=../etc/passwd", ""); rr.Code != http.StatusBadRequest {
		t.Fatalf("traversal GET = %d, want 400", rr.Code)
	}
	if rr := do(http.MethodPut, "/api/note?path=.obsidian/app.json", `{"content":"x"}`); rr.Code != http.StatusBadRequest {
		t.Fatalf(".obsidian PUT = %d, want 400", rr.Code)
	}

	// Rename updates README.md link
	rr = do(http.MethodPost, "/api/note/rename", `{"from":"Target.md","to":"Moved/Renamed.md"}`)
	if rr.Code != http.StatusOK {
		t.Fatalf("rename = %d body=%s", rr.Code, rr.Body.String())
	}
	var renResp struct {
		UpdatedFiles []string `json:"updatedFiles"`
	}
	_ = json.Unmarshal(rr.Body.Bytes(), &renResp)
	if len(renResp.UpdatedFiles) != 1 || renResp.UpdatedFiles[0] != "README.md" {
		t.Fatalf("rename updatedFiles = %v, want [README.md]", renResp.UpdatedFiles)
	}

	// Resolve, Search, Tags, Files
	rr = do(http.MethodGet, "/api/resolve?target=Renamed&from=README.md", "")
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"Moved/Renamed.md"`) {
		t.Fatalf("resolve = %d %s", rr.Code, rr.Body.String())
	}
	rr = do(http.MethodGet, "/api/search?q=Renamed&tag=obsidian", "")
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"README.md"`) {
		t.Fatalf("search = %d %s", rr.Code, rr.Body.String())
	}
	rr = do(http.MethodGet, "/api/tags", "")
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"obsidian"`) {
		t.Fatalf("tags = %d %s", rr.Code, rr.Body.String())
	}
	rr = do(http.MethodGet, "/api/files?q=Ren", "")
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"Moved/Renamed.md"`) {
		t.Fatalf("files = %d %s", rr.Code, rr.Body.String())
	}

	// Create folder & Delete to .trash
	if rr := do(http.MethodPost, "/api/folder", `{"path":"Projects/2026"}`); rr.Code != http.StatusCreated {
		t.Fatalf("create folder = %d %s", rr.Code, rr.Body.String())
	}
	if rr := do(http.MethodDelete, "/api/note?path=Moved/Renamed.md", ""); rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `".trash/`) {
		t.Fatalf("delete = %d %s", rr.Code, rr.Body.String())
	}

	// Asset SVG upload & serve with Content-Security-Policy: sandbox
	svgBody := `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`
	if rr := do(http.MethodPost, "/api/asset?path=attachments/icon.svg", svgBody); rr.Code != http.StatusCreated {
		t.Fatalf("upload svg = %d %s", rr.Code, rr.Body.String())
	}
	rr = do(http.MethodGet, "/api/asset?path=attachments/icon.svg", "")
	if rr.Code != http.StatusOK {
		t.Fatalf("get svg = %d", rr.Code)
	}
	if rr.Header().Get("Content-Security-Policy") != "sandbox" {
		t.Errorf("SVG missing Content-Security-Policy: sandbox, got %q", rr.Header().Get("Content-Security-Policy"))
	}
	if rr.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Errorf("asset missing nosniff header")
	}

	// Oversized asset (>15 MiB) returns 413
	bigReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8087/api/asset?path=big.png", bytes.NewReader(make([]byte, vault.MaxAssetSize+10)))
	bigRR := httptest.NewRecorder()
	srv.ServeHTTP(bigRR, bigReq)
	if bigRR.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized asset = %d, want 413", bigRR.Code)
	}

	// SPA fallback & unknown API 404 JSON
	if rr := do(http.MethodGet, "/some/spa/route", ""); rr.Code != http.StatusOK || !strings.Contains(rr.Header().Get("Content-Type"), "text/html") {
		t.Fatalf("SPA fallback = %d %q", rr.Code, rr.Header().Get("Content-Type"))
	}
	if rr := do(http.MethodGet, "/api/does-not-exist", ""); rr.Code != http.StatusNotFound || !strings.Contains(rr.Header().Get("Content-Type"), "application/json") {
		t.Fatalf("unknown API = %d %q", rr.Code, rr.Header().Get("Content-Type"))
	}
}

func TestAPIDailyNoteSubvaultAware(t *testing.T) {
	srv, dir := setupTestServer(t, "")
	_ = os.MkdirAll(filepath.Join(dir, "Projects/.obsidian"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "Projects/.obsidian/daily-notes.json"), []byte(`{"folder":"/Daily","format":"YYYY/MM/YYYY-MM-DD-dddd"}`), 0o644)

	do := func(method, target, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, "http://127.0.0.1:8087"+target, strings.NewReader(body))
		rr := httptest.NewRecorder()
		srv.ServeHTTP(rr, req)
		return rr
	}

	// Config exposes discovered sub-vault daily notes configs
	rr := do(http.MethodGet, "/api/config", "")
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"YYYY/MM/YYYY-MM-DD-dddd"`) {
		t.Fatalf("/api/config missing sub-vault dailyNotes: %d %s", rr.Code, rr.Body.String())
	}

	// Auto-detect Projects sub-vault from active note path
	rr = do(http.MethodPost, "/api/daily-note", `{"from":"Projects/Tickets/Foo.md","date":"2026-12-30","time":"09:30"}`)
	if rr.Code != http.StatusCreated {
		t.Fatalf("POST /api/daily-note = %d %s", rr.Code, rr.Body.String())
	}
	var resp struct {
		Path    string `json:"path"`
		Vault   string `json:"vault"`
		Created bool   `json:"created"`
	}
	_ = json.Unmarshal(rr.Body.Bytes(), &resp)
	if !resp.Created || resp.Vault != "Projects" || resp.Path != "Projects/Daily/2026/12/2026-12-30-Wednesday.md" {
		t.Fatalf("unexpected daily-note response: %+v", resp)
	}

	// Second call returns 200 and Created=false
	rr = do(http.MethodPost, "/api/daily-note", `{"vault":"Projects","date":"2026-12-30"}`)
	if rr.Code != http.StatusOK {
		t.Fatalf("second POST /api/daily-note = %d %s", rr.Code, rr.Body.String())
	}
	_ = json.Unmarshal(rr.Body.Bytes(), &resp)
	if resp.Created {
		t.Fatalf("expected Created=false on repeat call")
	}

	// Invalid date returns 400
	if rr := do(http.MethodPost, "/api/daily-note", `{"date":"not-a-date"}`); rr.Code != http.StatusBadRequest {
		t.Fatalf("invalid date = %d, want 400", rr.Code)
	}

	// Newly created daily note is immediately searchable in /api/files
	rr = do(http.MethodGet, "/api/files?q=2026-12-30", "")
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), "Projects/Daily/2026/12/2026-12-30-Wednesday.md") {
		t.Fatalf("daily note missing from index: %d %s", rr.Code, rr.Body.String())
	}

	// PUT /api/daily-note/config updates root .obsidian/daily-notes.json
	rr = do(http.MethodPut, "/api/daily-note/config", `{"vault":"","folder":"Daily","format":"YYYY/MM/YYYY-MM-DD-dddd","template":""}`)
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"folder":"Daily"`) {
		t.Fatalf("PUT /api/daily-note/config = %d %s", rr.Code, rr.Body.String())
	}

	// New root daily note uses the updated config immediately
	rr = do(http.MethodPost, "/api/daily-note", `{"vault":"","date":"2026-12-30"}`)
	if rr.Code != http.StatusCreated || !strings.Contains(rr.Body.String(), `"Daily/2026/12/2026-12-30-Wednesday.md"`) {
		t.Fatalf("POST /api/daily-note after config update = %d %s", rr.Code, rr.Body.String())
	}

	// Invalid folder rejected with 400; unknown vault rejected with 404
	if rr := do(http.MethodPut, "/api/daily-note/config", `{"vault":"","folder":"../bad","format":"YYYY-MM-DD"}`); rr.Code != http.StatusBadRequest {
		t.Fatalf("invalid folder = %d, want 400", rr.Code)
	}
	if rr := do(http.MethodPut, "/api/daily-note/config", `{"vault":"Missing","folder":"Daily","format":"YYYY-MM-DD"}`); rr.Code != http.StatusNotFound {
		t.Fatalf("unknown vault = %d, want 404", rr.Code)
	}
}
