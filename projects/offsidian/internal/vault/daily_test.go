package vault

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestFormatMoment(t *testing.T) {
	ts := time.Date(2026, time.December, 30, 9, 5, 7, 0, time.UTC)
	cases := []struct {
		layout string
		want   string
	}{
		{"YYYY-MM-DD", "2026-12-30"},
		{"YYYY/MM/YYYY-MM-DD-dddd", "2026/12/2026-12-30-Wednesday"},
		{"YY/M/D-ddd-dd", "26/12/30-Wed-We"},
		{"MMMM MMM", "December Dec"},
		{"[Week] YYYY-MM-DD HH:mm:ss A", "Week 2026-12-30 09:05:07 AM"},
		{"h:m a", "9:5 am"},
	}
	for _, tc := range cases {
		if got := FormatMoment(tc.layout, ts); got != tc.want {
			t.Errorf("FormatMoment(%q) = %q, want %q", tc.layout, got, tc.want)
		}
	}
}

func TestSubvaultDailyNotesAndTemplates(t *testing.T) {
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

	// Root vault: default daily notes config (no daily-notes.json)
	mustWrite(".obsidian/core-plugins.json", `{"daily-notes": true}`)
	// Projects sub-vault: custom folder + YYYY/MM/YYYY-MM-DD-dddd + template
	mustWrite("Projects/.obsidian/core-plugins.json", `{"daily-notes": true}`)
	mustWrite("Projects/.obsidian/daily-notes.json", `{"folder": "/Daily", "format": "YYYY/MM/YYYY-MM-DD-dddd", "template": "Templates/Daily"}`)
	mustWrite("Projects/.obsidian/templates.json", `{"dateFormat": "YYYY-MM-DD", "timeFormat": "HH:mm"}`)
	mustWrite("Projects/Templates/Daily.md", "# {{title}}\nDate: {{date}} ({{date:dddd}}) at {{time}}\n")
	// Work sub-vault: legacy array core-plugins.json format
	mustWrite("Work/.obsidian/core-plugins.json", `["file-explorer", "daily-notes"]`)

	v, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()

	cfgs := v.DailyNoteConfigs()
	if len(cfgs) != 3 {
		t.Fatalf("len(DailyNoteConfigs) = %d, want 3: %+v", len(cfgs), cfgs)
	}
	if cfgs[0].Vault != "" || cfgs[1].Vault != "Projects" || cfgs[2].Vault != "Work" {
		t.Fatalf("unexpected sub-vault order: %+v", cfgs)
	}
	if !cfgs[1].HasCustomConfig || cfgs[1].Folder != "Daily" || cfgs[1].Format != "YYYY/MM/YYYY-MM-DD-dddd" {
		t.Fatalf("unexpected Projects config: %+v", cfgs[1])
	}
	if !cfgs[2].Enabled || cfgs[2].Format != "YYYY-MM-DD" {
		t.Fatalf("unexpected Work config: %+v", cfgs[2])
	}

	now := time.Date(2026, time.December, 30, 14, 58, 0, 0, time.UTC)

	// Infer Projects sub-vault from a nested note path
	res, err := v.EnsureDailyNote("", "Projects/Tickets/Foo.md", false, now)
	if err != nil {
		t.Fatal(err)
	}
	if !res.Created || res.Vault != "Projects" || res.Path != "Projects/Daily/2026/12/2026-12-30-Wednesday.md" {
		t.Fatalf("unexpected EnsureDailyNote result: %+v", res)
	}

	note, err := v.ReadNote(res.Path)
	if err != nil {
		t.Fatal(err)
	}
	wantBody := "# 2026-12-30-Wednesday\nDate: 2026-12-30 (Wednesday) at 14:58\n"
	if note.Content != wantBody {
		t.Fatalf("template content = %q, want %q", note.Content, wantBody)
	}

	// Second call is idempotent and preserves edits
	if _, err := v.WriteNote(res.Path, "keep my notes\n", note.ETag, false); err != nil {
		t.Fatal(err)
	}
	res2, err := v.EnsureDailyNote("", "Projects/Tickets/Foo.md", false, now)
	if err != nil {
		t.Fatal(err)
	}
	if res2.Created {
		t.Fatal("expected Created=false when daily note already exists")
	}
	noteAfter, _ := v.ReadNote(res.Path)
	if noteAfter.Content != "keep my notes\n" {
		t.Fatalf("existing daily note was overwritten: %q", noteAfter.Content)
	}

	// Explicit sub-vault selection
	workRes, err := v.EnsureDailyNote("Work", "", true, now)
	if err != nil {
		t.Fatal(err)
	}
	if !workRes.Created || workRes.Path != "Work/2026-12-30.md" {
		t.Fatalf("unexpected Work daily note: %+v", workRes)
	}

	// Explicit root vault selection
	rootRes, err := v.EnsureDailyNote("", "Projects/Tickets/Foo.md", true, now)
	if err != nil {
		t.Fatal(err)
	}
	if !rootRes.Created || rootRes.Path != "2026-12-30.md" {
		t.Fatalf("unexpected root daily note: %+v", rootRes)
	}

	// Unknown explicit sub-vault fails cleanly
	if _, err := v.EnsureDailyNote("Nope", "", true, now); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for unknown sub-vault, got %v", err)
	}
}

func TestSaveDailyNoteConfig(t *testing.T) {
	dir := t.TempDir()
	_ = os.MkdirAll(filepath.Join(dir, ".obsidian"), 0o755)
	_ = os.MkdirAll(filepath.Join(dir, "Projects/.obsidian"), 0o755)
	_ = os.WriteFile(
		filepath.Join(dir, "Projects/.obsidian/daily-notes.json"),
		[]byte(`{"folder":"/Daily","format":"YYYY-MM-DD","autorun":true}`),
		0o644,
	)

	v, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()

	// Create root .obsidian/daily-notes.json from scratch
	updated, err := v.SaveDailyNoteConfig("", "/Daily", "YYYY/MM/YYYY-MM-DD-dddd", "")
	if err != nil {
		t.Fatalf("SaveDailyNoteConfig root: %v", err)
	}
	if !updated.HasCustomConfig || updated.Folder != "Daily" || updated.Format != "YYYY/MM/YYYY-MM-DD-dddd" {
		t.Fatalf("unexpected saved root config: %+v", updated)
	}

	now := time.Date(2026, time.December, 30, 10, 0, 0, 0, time.UTC)
	res, err := v.EnsureDailyNote("", "", true, now)
	if err != nil {
		t.Fatalf("EnsureDailyNote after save: %v", err)
	}
	if res.Path != "Daily/2026/12/2026-12-30-Wednesday.md" {
		t.Fatalf("daily path = %q, want Daily/2026/12/2026-12-30-Wednesday.md", res.Path)
	}

	// Updating sub-vault preserves unknown keys like autorun
	if _, err := v.SaveDailyNoteConfig("Projects", "Journal", "YYYY/YYYY-MM-DD", "Templates/Daily"); err != nil {
		t.Fatalf("SaveDailyNoteConfig Projects: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "Projects/.obsidian/daily-notes.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !containsAll(string(raw), `"autorun": true`, `"folder": "Journal"`, `"format": "YYYY/YYYY-MM-DD"`, `"template": "Templates/Daily"`) {
		t.Fatalf("unexpected written json: %s", string(raw))
	}

	// Rejects traversal, forbidden dirs, and unknown sub-vaults
	if _, err := v.SaveDailyNoteConfig("", "../escape", "YYYY-MM-DD", ""); !errors.Is(err, ErrInvalidPath) {
		t.Fatalf("expected ErrInvalidPath for traversal folder, got %v", err)
	}
	if _, err := v.SaveDailyNoteConfig("", "Daily", "../YYYY-MM-DD", ""); !errors.Is(err, ErrInvalidPath) {
		t.Fatalf("expected ErrInvalidPath for traversal format, got %v", err)
	}
	if _, err := v.SaveDailyNoteConfig("", ".obsidian", "YYYY-MM-DD", ""); !errors.Is(err, ErrInvalidPath) {
		t.Fatalf("expected ErrInvalidPath for .obsidian folder, got %v", err)
	}
	if _, err := v.SaveDailyNoteConfig("", "Daily", "YYYY-MM-DD", "../secret.md"); !errors.Is(err, ErrInvalidPath) {
		t.Fatalf("expected ErrInvalidPath for traversal template, got %v", err)
	}
	if _, err := v.SaveDailyNoteConfig("UnknownVault", "Daily", "YYYY-MM-DD", ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for unknown vault, got %v", err)
	}
}

func containsAll(s string, subs ...string) bool {
	for _, sub := range subs {
		if !containsStr(s, sub) {
			return false
		}
	}
	return true
}

func containsStr(s, sub string) bool {
	return len(sub) == 0 || (len(s) >= len(sub) && indexOf(s, sub) >= 0)
}

func indexOf(s, sub string) int {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return i
		}
	}
	return -1
}
