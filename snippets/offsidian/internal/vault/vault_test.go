package vault

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestValidatePath(t *testing.T) {
	valid := []string{
		"README.md",
		"Projects/Architecture Design.md",
		"Interview Prep/System Design/1..md",
		"Notes on 'Plain Text'.md",
		"Projects/Tickets/Alert config 'SyncHook'.md",
		"attachments/paste-123.png",
	}
	for _, p := range valid {
		got, err := ValidatePath(p)
		if err != nil {
			t.Errorf("ValidatePath(%q) unexpected error: %v", p, err)
		}
		if got != p {
			t.Errorf("ValidatePath(%q) = %q, want %q", p, got, p)
		}
	}

	invalid := []string{
		"",
		"/",
		"/etc/passwd",
		"../secret.md",
		"a/../b.md",
		"a/..",
		".",
		"./README.md",
		"a//b.md",
		"dir/",
		"foo\\bar.md",
		"foo\x00.md",
		".git/config",
		"sub/.git/HEAD",
		".obsidian/app.json",
		"Projects/.obsidian/app.json",
		"Work/.obsidian/workspace.json",
		".trash/20260101T000000Z/Old.md",
		".DS_Store",
		"Work/.DS_Store",
		".offsidian-tmp-abc",
	}
	for _, p := range invalid {
		if _, err := ValidatePath(p); !errors.Is(err, ErrInvalidPath) {
			t.Errorf("ValidatePath(%q) = %v, want ErrInvalidPath", p, err)
		}
	}
}

func TestSymlinkEscapeBlocked(t *testing.T) {
	vaultDir := t.TempDir()
	outsideDir := t.TempDir()
	outsideFile := filepath.Join(outsideDir, "secret.md")
	if err := os.WriteFile(outsideFile, []byte("top secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	outsidePNG := filepath.Join(outsideDir, "pic.png")
	if err := os.WriteFile(outsidePNG, []byte("pngdata"), 0o644); err != nil {
		t.Fatal(err)
	}

	// File symlink escaping vault.
	if err := os.Symlink(outsideFile, filepath.Join(vaultDir, "escape.md")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsidePNG, filepath.Join(vaultDir, "escape.png")); err != nil {
		t.Fatal(err)
	}
	// Directory symlink escaping vault.
	if err := os.Symlink(outsideDir, filepath.Join(vaultDir, "escapedir")); err != nil {
		t.Fatal(err)
	}

	v, err := Open(vaultDir)
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()

	if _, err := v.ReadNote("escape.md"); err == nil {
		t.Fatal("expected symlink escape ReadNote to fail")
	}
	if _, err := v.ReadNote("escapedir/secret.md"); err == nil {
		t.Fatal("expected directory symlink escape ReadNote to fail")
	}
	if _, err := v.WriteNote("escapedir/pwn.md", "pwned", "", true); err == nil {
		t.Fatal("expected directory symlink escape WriteNote to fail")
	}
	if _, _, _, err := v.ReadAsset("escape.png"); err == nil {
		t.Fatal("expected symlink escape ReadAsset to fail")
	}
	if _, _, err := v.WriteAsset("escapedir/pwn.png", strings.NewReader("x"), 1024, true); err == nil {
		t.Fatal("expected directory symlink escape WriteAsset to fail")
	}
	if _, err := v.Delete("escape.md"); err == nil {
		t.Fatal("expected symlink escape Delete to fail")
	}
	// Verify outside file untouched.
	got, err := os.ReadFile(outsideFile)
	if err != nil || string(got) != "top secret" {
		t.Fatalf("outside file was modified: %q %v", string(got), err)
	}
}

func TestAtomicWriteCRLFAndETagConflict(t *testing.T) {
	dir := t.TempDir()
	// Pre-create a CRLF file.
	crlfPath := filepath.Join(dir, "CRLF.md")
	if err := os.WriteFile(crlfPath, []byte("# Title\r\nLine 1\r\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	v, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()

	// Create new LF note.
	res, err := v.WriteNote("New.md", "# Hello\nWorld\n", "", false)
	if err != nil {
		t.Fatal(err)
	}
	if !res.Created {
		t.Error("expected Created=true")
	}
	raw, _ := os.ReadFile(filepath.Join(dir, "New.md"))
	if bytes.Contains(raw, []byte("\r\n")) {
		t.Error("new LF note should remain LF")
	}

	// Update CRLF note with LF payload -> CRLF preserved.
	n, err := v.ReadNote("CRLF.md")
	if err != nil {
		t.Fatal(err)
	}
	upd, err := v.WriteNote("CRLF.md", "# Title\nUpdated\n", n.ETag, false)
	if err != nil {
		t.Fatal(err)
	}
	if upd.Created {
		t.Error("expected Created=false on update")
	}
	rawCRLF, _ := os.ReadFile(crlfPath)
	if string(rawCRLF) != "# Title\r\nUpdated\r\n" {
		t.Fatalf("CRLF not preserved: %q", string(rawCRLF))
	}

	// Stale ETag rejected with ConflictError when force=false.
	_, err = v.WriteNote("CRLF.md", "stale write", n.ETag, false)
	var conflict *ConflictError
	if !errors.As(err, &conflict) {
		t.Fatalf("expected ConflictError, got %v", err)
	}
	if conflict.CurrentETag != upd.ETag {
		t.Errorf("conflict.CurrentETag = %q, want %q", conflict.CurrentETag, upd.ETag)
	}

	// Force overwrite succeeds despite stale ETag.
	if _, err := v.WriteNote("CRLF.md", "forced\n", n.ETag, true); err != nil {
		t.Fatalf("force write failed: %v", err)
	}

	// Verify no temp files left behind.
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".offsidian-tmp-") {
			t.Errorf("leftover temp file: %s", e.Name())
		}
	}
}

func TestDeleteToTrash(t *testing.T) {
	dir := t.TempDir()
	v, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()

	if _, err := v.WriteNote("Sub/Note.md", "keep me", "", false); err != nil {
		t.Fatal(err)
	}
	if _, err := v.Mkdir("EmptyDir"); err != nil {
		t.Fatal(err)
	}

	// Non-empty dir delete must fail.
	if _, err := v.Delete("Sub"); !errors.Is(err, ErrNotEmpty) {
		t.Fatalf("expected ErrNotEmpty for non-empty dir, got %v", err)
	}

	trashedTo, err := v.Delete("Sub/Note.md")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(trashedTo, ".trash/") || !strings.HasSuffix(trashedTo, "/Sub/Note.md") {
		t.Fatalf("unexpected trashedTo: %q", trashedTo)
	}
	if _, err := os.Stat(filepath.Join(dir, "Sub/Note.md")); !os.IsNotExist(err) {
		t.Error("original file still exists after delete")
	}
	data, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(trashedTo)))
	if err != nil || string(data) != "keep me" {
		t.Fatalf("trashed file contents mismatch: %q %v", string(data), err)
	}

	// Empty dir can be deleted to trash.
	if _, err := v.Delete("EmptyDir"); err != nil {
		t.Fatalf("delete empty dir failed: %v", err)
	}
}

func TestRenameUpdatesWikilinksAndSkipsCode(t *testing.T) {
	dir := t.TempDir()
	mustWrite := func(rel, content string) {
		t.Helper()
		full := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	mustWrite("Old Note.md", "# Old\n")
	mustWrite("Ref.md", ""+
		"Link: [[Old Note]]\r\n"+
		"Heading: [[Old Note#Section]]\r\n"+
		"Block: [[Old Note#^blk1]]\r\n"+
		"Alias: [[Old Note|Display]]\r\n"+
		"Embed: ![[Old Note | center]]\r\n"+
		"Inline code: `[[Old Note]]`\r\n"+
		"```md\r\n"+
		"[[Old Note]]\r\n"+
		"```\r\n"+
		"~~~\r\n"+
		"![[Old Note]]\r\n"+
		"~~~\r\n")
	mustWrite("Unrelated.md", "No links here\n")

	v, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()

	updated, err := v.Rename("Old Note.md", "Archive/New Note.md", true)
	if err != nil {
		t.Fatal(err)
	}
	if len(updated) != 1 || updated[0] != "Ref.md" {
		t.Fatalf("updated = %v, want [Ref.md]", updated)
	}

	gotBytes, err := os.ReadFile(filepath.Join(dir, "Ref.md"))
	if err != nil {
		t.Fatal(err)
	}
	want := "" +
		"Link: [[New Note]]\r\n" +
		"Heading: [[New Note#Section]]\r\n" +
		"Block: [[New Note#^blk1]]\r\n" +
		"Alias: [[New Note|Display]]\r\n" +
		"Embed: ![[New Note | center]]\r\n" +
		"Inline code: `[[Old Note]]`\r\n" +
		"```md\r\n" +
		"[[Old Note]]\r\n" +
		"```\r\n" +
		"~~~\r\n" +
		"![[Old Note]]\r\n" +
		"~~~\r\n"
	if string(gotBytes) != want {
		t.Fatalf("rewritten Ref.md mismatch:\ngot:\n%q\nwant:\n%q", string(gotBytes), want)
	}
}

func TestAssetsAndConfig(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, ".obsidian"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(dir, ".obsidian/app.json"), []byte(`{"vimMode":true,"showLineNumber":true,"alwaysUpdateLinks":true}`), 0o644)
	_ = os.WriteFile(filepath.Join(dir, ".obsidian/appearance.json"), []byte(`{"accentColor":"#de38ff","theme":"moonstone"}`), 0o644)

	v, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()

	cfg := v.ReadConfig()
	if !cfg.VimMode || !cfg.ShowLineNumber || !cfg.AlwaysUpdateLinks || cfg.AccentColor != "#de38ff" || cfg.Theme != "light" {
		t.Fatalf("unexpected config: %+v", cfg)
	}

	// Disallowed asset extension rejected.
	if _, _, err := v.WriteAsset("evil.html", strings.NewReader("<script>"), 1024, false); !errors.Is(err, ErrUnsupportedMediaType) {
		t.Fatalf("expected ErrUnsupportedMediaType, got %v", err)
	}

	// Valid PNG upload, duplicate blocked without overwrite, size cap enforced.
	if _, size, err := v.WriteAsset("attachments/a.png", bytes.NewReader([]byte{1, 2, 3}), 1024, false); err != nil || size != 3 {
		t.Fatalf("WriteAsset failed: size=%d err=%v", size, err)
	}
	if _, _, err := v.WriteAsset("attachments/a.png", bytes.NewReader([]byte{4}), 1024, false); !errors.Is(err, ErrAlreadyExists) {
		t.Fatalf("expected ErrAlreadyExists, got %v", err)
	}
	if _, _, err := v.WriteAsset("attachments/big.png", bytes.NewReader(make([]byte, 10)), 5, false); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("expected ErrTooLarge, got %v", err)
	}
}
