package vault

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const MaxAssetSize int64 = 15 << 20 // 15 MiB

var (
	ErrInvalidPath          = errors.New("invalid or disallowed path")
	ErrNotFound             = errors.New("not found")
	ErrAlreadyExists        = errors.New("already exists")
	ErrTooLarge             = errors.New("payload too large")
	ErrUnsupportedMediaType = errors.New("unsupported file type")
	ErrNotEmpty             = errors.New("directory not empty")
)

// ConflictError is returned when PUT /api/note sees an ETag mismatch and force is false.
type ConflictError struct {
	CurrentETag  string
	CurrentMtime time.Time
}

func (e *ConflictError) Error() string {
	return "note modified externally"
}

// NoteFile holds the raw contents and metadata of a markdown note on disk.
type NoteFile struct {
	Path    string
	Name    string
	Content string
	ETag    string
	Mtime   time.Time
	Size    int64
}

// WriteResult describes the outcome of WriteNote.
type WriteResult struct {
	Path    string
	ETag    string
	Mtime   time.Time
	Size    int64
	Created bool
}

// Config represents read-only .obsidian hints exposed by /api/config.
type Config struct {
	VaultName         string            `json:"vaultName"`
	VimMode           bool              `json:"vimMode"`
	ShowLineNumber    bool              `json:"showLineNumber"`
	AlwaysUpdateLinks bool              `json:"alwaysUpdateLinks"`
	AccentColor       string            `json:"accentColor"`
	Theme             string            `json:"theme"`
	DailyNotes        []DailyNoteConfig `json:"dailyNotes"`
}

var allowedAssetMIMEs = map[string]string{
	".png":  "image/png",
	".jpg":  "image/jpeg",
	".jpeg": "image/jpeg",
	".gif":  "image/gif",
	".webp": "image/webp",
	".svg":  "image/svg+xml",
	".pdf":  "application/pdf",
}

// Vault provides confined, atomic filesystem access to an Obsidian vault directory.
type Vault struct {
	rootDir string
	root    *os.Root
	mu      sync.Mutex
}

// Open opens and confines access to dir via os.Root.
func Open(dir string) (*Vault, error) {
	if strings.TrimSpace(dir) == "" {
		return nil, fmt.Errorf("vault path is required")
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil, fmt.Errorf("resolve vault path: %w", err)
	}
	resolved, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return nil, fmt.Errorf("open vault dir: %w", err)
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return nil, fmt.Errorf("stat vault dir: %w", err)
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("vault path is not a directory: %s", resolved)
	}
	root, err := os.OpenRoot(resolved)
	if err != nil {
		return nil, fmt.Errorf("open vault root: %w", err)
	}
	return &Vault{
		rootDir: resolved,
		root:    root,
	}, nil
}

// Close releases the underlying os.Root file descriptor.
func (v *Vault) Close() error {
	if v == nil || v.root == nil {
		return nil
	}
	return v.root.Close()
}

// RootDir returns the canonical filesystem path of the vault root.
func (v *Vault) RootDir() string {
	return v.rootDir
}

// IsIgnoredDir returns true for vault directories excluded from tree, search, and indexing.
func IsIgnoredDir(name string) bool {
	switch name {
	case ".git", ".obsidian", ".trash", "node_modules":
		return true
	default:
		return false
	}
}

// IsViewableAsset reports whether rel has an allowlisted attachment extension and returns its MIME type.
func IsViewableAsset(rel string) (string, bool) {
	ext := strings.ToLower(path.Ext(rel))
	mime, ok := allowedAssetMIMEs[ext]
	return mime, ok
}

// IsMarkdownPath reports whether rel has a .md extension.
func IsMarkdownPath(rel string) bool {
	return strings.EqualFold(path.Ext(rel), ".md")
}

// ETag computes the SHA-256 ETag for raw file bytes.
func ETag(data []byte) string {
	sum := sha256.Sum256(data)
	return "sha256-" + hex.EncodeToString(sum[:])
}

// ValidatePath validates a relative POSIX vault path, blocking traversal, absolute paths,
// NUL bytes, backslashes, and forbidden segments (.git, .obsidian, .trash, .DS_Store) at any depth.
// Filenames containing ".." as a substring (e.g. "1..md") are permitted because checks are per-segment.
func ValidatePath(rel string) (string, error) {
	if rel == "" {
		return "", ErrInvalidPath
	}
	if strings.ContainsRune(rel, '\x00') || strings.ContainsRune(rel, '\\') {
		return "", ErrInvalidPath
	}
	if strings.HasPrefix(rel, "/") || strings.HasSuffix(rel, "/") {
		return "", ErrInvalidPath
	}
	parts := strings.Split(rel, "/")
	for _, seg := range parts {
		if seg == "" || seg == "." || seg == ".." {
			return "", ErrInvalidPath
		}
		switch seg {
		case ".git", ".obsidian", ".trash", ".DS_Store":
			return "", ErrInvalidPath
		}
		if strings.HasPrefix(seg, ".offsidian-tmp-") {
			return "", ErrInvalidPath
		}
	}
	return rel, nil
}

// ValidateNotePath validates a markdown note path.
func ValidateNotePath(rel string) (string, error) {
	clean, err := ValidatePath(rel)
	if err != nil {
		return "", err
	}
	if !IsMarkdownPath(clean) {
		return "", ErrInvalidPath
	}
	return clean, nil
}

// ValidateAssetPath validates an attachment path and returns its allowlisted MIME type.
func ValidateAssetPath(rel string) (string, string, error) {
	clean, err := ValidatePath(rel)
	if err != nil {
		return "", "", err
	}
	mime, ok := IsViewableAsset(clean)
	if !ok {
		return "", "", ErrUnsupportedMediaType
	}
	return clean, mime, nil
}

// ReadNote reads a markdown note safely within the vault root.
func (v *Vault) ReadNote(rel string) (NoteFile, error) {
	clean, err := ValidateNotePath(rel)
	if err != nil {
		return NoteFile{}, err
	}
	return v.readNoteNoValidate(clean)
}

func (v *Vault) readNoteNoValidate(clean string) (NoteFile, error) {
	info, err := v.root.Stat(clean)
	if err != nil {
		return NoteFile{}, mapRootErr(err)
	}
	if info.IsDir() {
		return NoteFile{}, ErrInvalidPath
	}
	data, err := v.root.ReadFile(clean)
	if err != nil {
		return NoteFile{}, mapRootErr(err)
	}
	return NoteFile{
		Path:    clean,
		Name:    path.Base(clean),
		Content: string(data),
		ETag:    ETag(data),
		Mtime:   info.ModTime().UTC(),
		Size:    int64(len(data)),
	}, nil
}

// ReadFileRaw reads a validated relative path via os.Root (used internally by index).
func (v *Vault) ReadFileRaw(rel string) ([]byte, fs.FileInfo, error) {
	clean, err := ValidatePath(rel)
	if err != nil {
		return nil, nil, err
	}
	info, err := v.root.Stat(clean)
	if err != nil {
		return nil, nil, mapRootErr(err)
	}
	if info.IsDir() {
		return nil, nil, ErrInvalidPath
	}
	data, err := v.root.ReadFile(clean)
	if err != nil {
		return nil, nil, mapRootErr(err)
	}
	return data, info, nil
}

// WriteNote atomically creates or updates a markdown note, checking ETag unless force is true,
// and preserving CRLF line endings when the existing file uses CRLF.
func (v *Vault) WriteNote(rel, content, expectedETag string, force bool) (WriteResult, error) {
	clean, err := ValidateNotePath(rel)
	if err != nil {
		return WriteResult{}, err
	}

	v.mu.Lock()
	defer v.mu.Unlock()

	var created bool
	var perm fs.FileMode = 0o644
	preserveCRLF := false

	existingInfo, statErr := v.root.Stat(clean)
	if statErr == nil {
		if existingInfo.IsDir() {
			return WriteResult{}, ErrInvalidPath
		}
		existingData, readErr := v.root.ReadFile(clean)
		if readErr != nil {
			return WriteResult{}, mapRootErr(readErr)
		}
		currentETag := ETag(existingData)
		if !force && expectedETag != "" && expectedETag != currentETag {
			return WriteResult{}, &ConflictError{
				CurrentETag:  currentETag,
				CurrentMtime: existingInfo.ModTime().UTC(),
			}
		}
		if bytes.Contains(existingData, []byte("\r\n")) {
			preserveCRLF = true
		}
		if mode := existingInfo.Mode().Perm(); mode != 0 {
			perm = mode
		}
	} else if errors.Is(statErr, fs.ErrNotExist) {
		if !force && expectedETag != "" {
			return WriteResult{}, &ConflictError{}
		}
		created = true
	} else {
		return WriteResult{}, mapRootErr(statErr)
	}

	out := content
	if preserveCRLF {
		out = strings.ReplaceAll(strings.ReplaceAll(out, "\r\n", "\n"), "\n", "\r\n")
	}
	data := []byte(out)

	if err := v.atomicWriteLocked(clean, data, perm); err != nil {
		return WriteResult{}, err
	}

	info, err := v.root.Stat(clean)
	if err != nil {
		return WriteResult{}, mapRootErr(err)
	}

	return WriteResult{
		Path:    clean,
		ETag:    ETag(data),
		Mtime:   info.ModTime().UTC(),
		Size:    int64(len(data)),
		Created: created,
	}, nil
}

// atomicWriteLocked writes data to a sibling temp file, fsyncs, and atomically renames over rel.
// Caller must hold v.mu.
func (v *Vault) atomicWriteLocked(clean string, data []byte, perm fs.FileMode) error {
	dir := path.Dir(clean)
	if dir != "." && dir != "" {
		if err := v.root.MkdirAll(dir, 0o755); err != nil {
			return mapRootErr(err)
		}
	}

	var randBuf [8]byte
	if _, err := rand.Read(randBuf[:]); err != nil {
		return fmt.Errorf("generate temp suffix: %w", err)
	}
	tmpName := ".offsidian-tmp-" + hex.EncodeToString(randBuf[:])
	tmpRel := tmpName
	if dir != "." && dir != "" {
		tmpRel = dir + "/" + tmpName
	}

	f, err := v.root.OpenFile(tmpRel, os.O_CREATE|os.O_EXCL|os.O_WRONLY, perm)
	if err != nil {
		return mapRootErr(err)
	}

	cleanup := true
	defer func() {
		if cleanup {
			_ = f.Close()
			_ = v.root.Remove(tmpRel)
		}
	}()

	if _, err := f.Write(data); err != nil {
		return fmt.Errorf("write temp file: %w", err)
	}
	if err := f.Sync(); err != nil {
		return fmt.Errorf("sync temp file: %w", err)
	}
	if err := f.Close(); err != nil {
		return fmt.Errorf("close temp file: %w", err)
	}
	if err := v.root.Rename(tmpRel, clean); err != nil {
		return mapRootErr(err)
	}
	cleanup = false
	return nil
}

// Delete moves a file or empty folder to .trash/<UTC-timestamp>/<relpath> inside the vault.
func (v *Vault) Delete(rel string) (string, error) {
	clean, err := ValidatePath(rel)
	if err != nil {
		return "", err
	}

	v.mu.Lock()
	defer v.mu.Unlock()

	info, err := v.root.Lstat(clean)
	if err != nil {
		return "", mapRootErr(err)
	}
	if info.Mode()&fs.ModeSymlink != 0 {
		// Verify symlink target does not escape root before acting; refuse dangling/escaping links.
		if _, statErr := v.root.Stat(clean); statErr != nil {
			return "", ErrInvalidPath
		}
	}
	if info.IsDir() {
		f, err := v.root.Open(clean)
		if err != nil {
			return "", mapRootErr(err)
		}
		entries, readErr := f.ReadDir(1)
		_ = f.Close()
		if readErr != nil && !errors.Is(readErr, io.EOF) {
			return "", mapRootErr(readErr)
		}
		if len(entries) > 0 {
			return "", ErrNotEmpty
		}
	}

	ts := time.Now().UTC().Format("20060102T150405Z")
	trashedTo := path.Join(".trash", ts, clean)
	if _, err := v.root.Lstat(trashedTo); err == nil {
		var b [4]byte
		_, _ = rand.Read(b[:])
		trashedTo = path.Join(".trash", ts+"-"+hex.EncodeToString(b[:]), clean)
	}

	trashParent := path.Dir(trashedTo)
	if err := v.root.MkdirAll(trashParent, 0o755); err != nil {
		return "", mapRootErr(err)
	}
	if err := v.root.Rename(clean, trashedTo); err != nil {
		return "", mapRootErr(err)
	}
	return trashedTo, nil
}

// Mkdir creates a folder (and any missing parents) inside the vault.
func (v *Vault) Mkdir(rel string) (string, error) {
	trimmed := strings.TrimSuffix(rel, "/")
	clean, err := ValidatePath(trimmed)
	if err != nil {
		return "", err
	}

	v.mu.Lock()
	defer v.mu.Unlock()

	if err := v.root.MkdirAll(clean, 0o755); err != nil {
		return "", mapRootErr(err)
	}
	return clean, nil
}

// ReadAsset reads an allowlisted attachment safely within the vault root.
func (v *Vault) ReadAsset(rel string) ([]byte, string, time.Time, error) {
	clean, mime, err := ValidateAssetPath(rel)
	if err != nil {
		return nil, "", time.Time{}, err
	}
	info, err := v.root.Stat(clean)
	if err != nil {
		return nil, "", time.Time{}, mapRootErr(err)
	}
	if info.IsDir() {
		return nil, "", time.Time{}, ErrInvalidPath
	}
	data, err := v.root.ReadFile(clean)
	if err != nil {
		return nil, "", time.Time{}, mapRootErr(err)
	}
	return data, mime, info.ModTime().UTC(), nil
}

// WriteAsset atomically stores an allowlisted attachment up to maxBytes.
func (v *Vault) WriteAsset(rel string, r io.Reader, maxBytes int64, overwrite bool) (string, int64, error) {
	clean, _, err := ValidateAssetPath(rel)
	if err != nil {
		return "", 0, err
	}
	if maxBytes <= 0 {
		maxBytes = MaxAssetSize
	}

	data, err := io.ReadAll(io.LimitReader(r, maxBytes+1))
	if err != nil {
		return "", 0, fmt.Errorf("read upload body: %w", err)
	}
	if int64(len(data)) > maxBytes {
		return "", 0, ErrTooLarge
	}

	v.mu.Lock()
	defer v.mu.Unlock()

	if !overwrite {
		if _, err := v.root.Lstat(clean); err == nil {
			return "", 0, ErrAlreadyExists
		} else if !errors.Is(err, fs.ErrNotExist) {
			return "", 0, mapRootErr(err)
		}
	}

	if err := v.atomicWriteLocked(clean, data, 0o644); err != nil {
		return "", 0, err
	}
	return clean, int64(len(data)), nil
}

// ReadConfig reads read-only Obsidian settings from .obsidian/app.json and .obsidian/appearance.json.
func (v *Vault) ReadConfig() Config {
	cfg := Config{
		VaultName:         filepath.Base(v.rootDir),
		VimMode:           false,
		ShowLineNumber:    false,
		AlwaysUpdateLinks: true,
		AccentColor:       "",
		Theme:             "light",
	}

	if data, err := v.root.ReadFile(".obsidian/app.json"); err == nil {
		var app struct {
			VimMode           *bool `json:"vimMode"`
			ShowLineNumber    *bool `json:"showLineNumber"`
			AlwaysUpdateLinks *bool `json:"alwaysUpdateLinks"`
		}
		if json.Unmarshal(data, &app) == nil {
			if app.VimMode != nil {
				cfg.VimMode = *app.VimMode
			}
			if app.ShowLineNumber != nil {
				cfg.ShowLineNumber = *app.ShowLineNumber
			}
			if app.AlwaysUpdateLinks != nil {
				cfg.AlwaysUpdateLinks = *app.AlwaysUpdateLinks
			}
		}
	}

	if data, err := v.root.ReadFile(".obsidian/appearance.json"); err == nil {
		var appearance struct {
			AccentColor string `json:"accentColor"`
			Theme       string `json:"theme"`
		}
		if json.Unmarshal(data, &appearance) == nil {
			cfg.AccentColor = appearance.AccentColor
			switch strings.ToLower(strings.TrimSpace(appearance.Theme)) {
			case "obsidian", "dark":
				cfg.Theme = "dark"
			case "moonstone", "light":
				cfg.Theme = "light"
			}
		}
	}

	cfg.DailyNotes = v.DailyNoteConfigs()
	return cfg
}

// Walk traverses the vault via os.Root.FS(), skipping ignored directories (.git, .obsidian, .trash, node_modules)
// at any nesting depth and skipping symlinks that escape the vault root.
func (v *Vault) Walk(fn func(rel string, d fs.DirEntry) error) error {
	return fs.WalkDir(v.root.FS(), ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			if p == "." {
				return err
			}
			return nil
		}
		if p == "." {
			return nil
		}
		name := d.Name()
		if d.IsDir() {
			if IsIgnoredDir(name) {
				return fs.SkipDir
			}
		} else {
			if name == ".DS_Store" || strings.HasPrefix(name, ".offsidian-tmp-") {
				return nil
			}
		}
		return fn(p, d)
	})
}

func mapRootErr(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, fs.ErrNotExist) {
		return ErrNotFound
	}
	// os.Root reports path escapes as PathError/invalid argument/permission or "escapes from parent".
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "escapes") || strings.Contains(msg, "invalid") || strings.Contains(msg, "outside") {
		return ErrInvalidPath
	}
	return err
}
