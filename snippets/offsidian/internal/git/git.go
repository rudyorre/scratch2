package git

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

const defaultGitTimeout = 60 * time.Second

// syncPathspecs keeps Status() and Sync() aligned so files Sync intentionally skips
// (.trash/ and workspace*.json) don't leave the UI permanently reporting unsynced changes.
var syncPathspecs = []string{
	".",
	":(exclude).trash",
	":(exclude).trash/**",
	":(exclude).obsidian/workspace*.json",
	":(exclude)**/.obsidian/workspace*.json",
}

// ErrDisabled is returned when git operations are requested for a vault without .git.
var ErrDisabled = errors.New("git is not enabled for this vault")

// Status matches GET /api/git/status.
type Status struct {
	Enabled    bool     `json:"enabled"`
	Branch     string   `json:"branch"`
	Ahead      int      `json:"ahead"`
	Behind     int      `json:"behind"`
	Changed    int      `json:"changed"`
	Dirty      bool     `json:"dirty"`
	Files      []string `json:"files"`
	LastCommit string   `json:"lastCommit"`
}

// PullResult matches POST /api/git/pull.
type PullResult struct {
	OK     bool   `json:"ok"`
	Output string `json:"output"`
}

// SyncResult matches POST /api/git/sync.
type SyncResult struct {
	OK        bool   `json:"ok"`
	Committed bool   `json:"committed"`
	Pushed    bool   `json:"pushed"`
	Output    string `json:"output"`
}

// Client executes serialized git commands against a vault directory.
type Client struct {
	dir     string
	enabled bool
	mu      sync.Mutex
}

// New initializes a git Client for dir. If dir has no .git entry or git is unavailable,
// the client degrades gracefully with Enabled() == false.
func New(dir string) *Client {
	c := &Client{dir: dir}
	if _, err := exec.LookPath("git"); err != nil {
		return c
	}
	if _, err := os.Stat(filepath.Join(dir, ".git")); err == nil {
		c.enabled = true
	}
	return c
}

// Enabled reports whether git sync is active for this vault.
func (c *Client) Enabled() bool {
	return c != nil && c.enabled
}

// Status returns the current repository branch, ahead/behind counts, dirty files, and last commit.
func (c *Client) Status(ctx context.Context) (Status, error) {
	if !c.Enabled() {
		return Status{Enabled: false, Files: []string{}}, nil
	}

	c.mu.Lock()
	defer c.mu.Unlock()

	statusArgs := append([]string{"status", "--porcelain=v1", "-b", "--"}, syncPathspecs...)
	out, err := c.run(ctx, statusArgs...)
	if err != nil {
		return Status{}, fmt.Errorf("git status: %w", err)
	}

	st := parsePorcelainStatus(out)
	st.Enabled = true

	if lastOut, err := c.run(ctx, "log", "-n", "1", "--format=%cI %s"); err == nil {
		st.LastCommit = strings.TrimSpace(lastOut)
	}
	return st, nil
}

// Pull runs git pull --rebase --autostash serialized by the client mutex.
func (c *Client) Pull(ctx context.Context) (PullResult, error) {
	if !c.Enabled() {
		return PullResult{}, ErrDisabled
	}

	c.mu.Lock()
	defer c.mu.Unlock()

	out, err := c.run(ctx, "pull", "--rebase", "--autostash")
	if err != nil {
		return PullResult{}, fmt.Errorf("git pull: %w", err)
	}
	return PullResult{
		OK:     true,
		Output: strings.TrimSpace(out),
	}, nil
}

// Sync stages vault changes (never committing .obsidian/workspace*.json or .trash/),
// commits if dirty, pulls --rebase --autostash, and pushes if a remote is configured.
func (c *Client) Sync(ctx context.Context, message string) (SyncResult, error) {
	if !c.Enabled() {
		return SyncResult{}, ErrDisabled
	}

	msg := strings.TrimSpace(message)
	if msg == "" {
		msg = "offsidian: web edit"
	}

	c.mu.Lock()
	defer c.mu.Unlock()

	var logs []string

	// Stage everything except workspace*.json (at root or nested sub-vaults) and .trash/.
	addArgs := append([]string{"add", "-A", "--"}, syncPathspecs...)
	if out, err := c.run(ctx, addArgs...); err != nil {
		return SyncResult{}, fmt.Errorf("git add: %w", err)
	} else if s := strings.TrimSpace(out); s != "" {
		logs = append(logs, s)
	}

	// Defensively unstage workspace*.json or .trash/ if previously staged externally.
	_, _ = c.run(ctx, "reset", "-q", "HEAD", "--",
		".trash",
		".obsidian/workspace*.json",
		"**/.obsidian/workspace*.json",
	)

	// Check whether anything is staged for commit.
	committed := false
	if _, err := c.run(ctx, "diff", "--cached", "--quiet"); err != nil {
		out, commitErr := c.run(ctx, "commit", "-m", msg)
		if commitErr != nil {
			return SyncResult{}, fmt.Errorf("git commit: %w", commitErr)
		}
		committed = true
		if s := strings.TrimSpace(out); s != "" {
			logs = append(logs, s)
		}
	}

	pushed := false
	remotesOut, _ := c.run(ctx, "remote")
	if strings.TrimSpace(remotesOut) != "" {
		pullOut, pullErr := c.run(ctx, "pull", "--rebase", "--autostash")
		if pullErr != nil {
			return SyncResult{Committed: committed, Output: strings.Join(logs, "\n")}, fmt.Errorf("git pull: %w", pullErr)
		}
		if s := strings.TrimSpace(pullOut); s != "" {
			logs = append(logs, s)
		}

		pushOut, pushErr := c.run(ctx, "push")
		if pushErr != nil {
			return SyncResult{Committed: committed, Output: strings.Join(logs, "\n")}, fmt.Errorf("git push: %w", pushErr)
		}
		pushed = true
		if s := strings.TrimSpace(pushOut); s != "" {
			logs = append(logs, s)
		}
	}

	return SyncResult{
		OK:        true,
		Committed: committed,
		Pushed:    pushed,
		Output:    strings.TrimSpace(strings.Join(logs, "\n")),
	}, nil
}

func (c *Client) run(ctx context.Context, args ...string) (string, error) {
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, defaultGitTimeout)
		defer cancel()
	}

	cmdArgs := append([]string{"-C", c.dir}, args...)
	cmd := exec.CommandContext(ctx, "git", cmdArgs...)
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0")

	var buf bytes.Buffer
	cmd.Stdout = &buf
	cmd.Stderr = &buf
	err := cmd.Run()
	out := buf.String()
	if err != nil {
		trimmed := strings.TrimSpace(out)
		if trimmed != "" {
			return out, fmt.Errorf("%w: %s", err, trimmed)
		}
		return out, err
	}
	return out, nil
}

func parsePorcelainStatus(out string) Status {
	st := Status{Files: []string{}}
	lines := strings.Split(strings.TrimRight(out, "\r\n"), "\n")
	for _, raw := range lines {
		line := strings.TrimRight(raw, "\r")
		if line == "" {
			continue
		}
		if strings.HasPrefix(line, "## ") {
			st.Branch, st.Ahead, st.Behind = parseBranchHeader(strings.TrimPrefix(line, "## "))
			continue
		}
		st.Files = append(st.Files, strings.TrimSpace(line))
	}
	st.Changed = len(st.Files)
	st.Dirty = st.Changed > 0
	return st
}

func parseBranchHeader(hdr string) (branch string, ahead, behind int) {
	hdr = strings.TrimSpace(hdr)
	if strings.HasPrefix(hdr, "No commits yet on ") {
		return strings.TrimPrefix(hdr, "No commits yet on "), 0, 0
	}
	if strings.HasPrefix(hdr, "Initial commit on ") {
		return strings.TrimPrefix(hdr, "Initial commit on "), 0, 0
	}
	if idx := strings.Index(hdr, " ["); idx >= 0 && strings.HasSuffix(hdr, "]") {
		bracket := hdr[idx+2 : len(hdr)-1]
		hdr = hdr[:idx]
		for _, part := range strings.Split(bracket, ",") {
			part = strings.TrimSpace(part)
			if strings.HasPrefix(part, "ahead ") {
				ahead, _ = strconv.Atoi(strings.TrimPrefix(part, "ahead "))
			} else if strings.HasPrefix(part, "behind ") {
				behind, _ = strconv.Atoi(strings.TrimPrefix(part, "behind "))
			}
		}
	}
	if dots := strings.Index(hdr, "..."); dots >= 0 {
		branch = hdr[:dots]
	} else {
		branch = hdr
	}
	return strings.TrimSpace(branch), ahead, behind
}
