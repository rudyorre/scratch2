package git

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestGitDisabledWithoutRepo(t *testing.T) {
	dir := t.TempDir()
	c := New(dir)
	if c.Enabled() {
		t.Fatal("expected git disabled when .git absent")
	}
	st, err := c.Status(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if st.Enabled || len(st.Files) != 0 {
		t.Fatalf("unexpected disabled status: %+v", st)
	}
	if _, err := c.Pull(context.Background()); err != ErrDisabled {
		t.Fatalf("expected ErrDisabled on Pull, got %v", err)
	}
	if _, err := c.Sync(context.Background(), ""); err != ErrDisabled {
		t.Fatalf("expected ErrDisabled on Sync, got %v", err)
	}
}

func TestGitStatusSyncExcludesWorkspaceAndTrash(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}

	bareDir := t.TempDir()
	workDir := t.TempDir()

	runGit := func(dir string, args ...string) string {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
		return string(out)
	}

	runGit(bareDir, "init", "--bare")
	runGit(workDir, "init", "-b", "master")
	runGit(workDir, "config", "user.name", "Test User")
	runGit(workDir, "config", "user.email", "test@example.com")
	runGit(workDir, "remote", "add", "origin", bareDir)

	// Seed initial commit and push.
	if err := os.WriteFile(filepath.Join(workDir, "README.md"), []byte("# Init\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(workDir, "add", "README.md")
	runGit(workDir, "commit", "-m", "initial")
	runGit(workDir, "push", "-u", "origin", "master")

	// Create a real note edit, plus workspace*.json (root & nested) and .trash/ files.
	mustWrite := func(rel, content string) {
		t.Helper()
		p := filepath.Join(workDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	mustWrite("Note.md", "# New Note\n")
	mustWrite(".obsidian/workspace.json", `{"a":1}`)
	mustWrite(".obsidian/workspace-mobile.json", `{"b":2}`)
	mustWrite("Projects/.obsidian/workspace-mobile.json", `{"c":3}`)
	mustWrite(".trash/20261226T100000Z/Old.md", "trashed\n")

	c := New(workDir)
	if !c.Enabled() {
		t.Fatal("expected git enabled")
	}

	st, err := c.Status(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !st.Enabled || st.Branch != "master" || !st.Dirty || st.Changed != 1 || st.LastCommit == "" {
		t.Fatalf("unexpected status (expected only Note.md): %+v", st)
	}

	res, err := c.Sync(context.Background(), "test web sync")
	if err != nil {
		t.Fatalf("Sync failed: %v", err)
	}
	if !res.OK || !res.Committed || !res.Pushed {
		t.Fatalf("unexpected sync result: %+v", res)
	}

	// Verify committed files include Note.md and NEVER include workspace*.json or .trash/.
	committedFiles := runGit(workDir, "show", "--pretty=", "--name-only", "HEAD")
	if !strings.Contains(committedFiles, "Note.md") {
		t.Errorf("expected Note.md in commit, got:\n%s", committedFiles)
	}
	for _, forbidden := range []string{"workspace.json", "workspace-mobile.json", ".trash"} {
		if strings.Contains(committedFiles, forbidden) {
			t.Errorf("forbidden file %q was committed:\n%s", forbidden, committedFiles)
		}
	}

	// After sync, Status must report clean even though .trash/ and workspace*.json remain untracked.
	stAfter, err := c.Status(context.Background())
	if err != nil {
		t.Fatalf("Status after sync failed: %v", err)
	}
	if stAfter.Dirty || stAfter.Changed != 0 {
		t.Fatalf("expected clean status after sync, got: %+v", stAfter)
	}

	// Pull should succeed cleanly.
	pullRes, err := c.Pull(context.Background())
	if err != nil || !pullRes.OK {
		t.Fatalf("Pull failed: res=%+v err=%v", pullRes, err)
	}
}
