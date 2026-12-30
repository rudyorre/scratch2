package index

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/rudyorre/offsidian/internal/vault"
)

func TestParseMarkdownFeatures(t *testing.T) {
	content := "---\r\n\r\n" +
		"aliases:\r\n" +
		"  - Primary Alias\r\n" +
		"tags: [excalidraw, project/alpha]\r\n" +
		"excalidraw-plugin: parsed\r\n" +
		"---\r\n" +
		"# Main Title\r\n" +
		"See [[Why Plain Text]] and ![[Drawing.excalidraw | center]] and #notes/workflow.\r\n" +
		"Ignore #1 and #2025 and https://example.com/page#fragment and `#notatag` and {#heading-id}.\r\n" +
		"%% kanban:settings\r\n" +
		"#commented-tag [[Ignored Link]]\r\n" +
		"%%\r\n" +
		"```go\r\n" +
		"# Not a heading\r\n" +
		"// #code-tag [[Code Link]]\r\n" +
		"```\r\n" +
		"## Real Subheading\r\n"

	parsed := ParseMarkdown("Projects/Excalidraw/System Diagram.md", content)

	if !parsed.IsExcalidraw {
		t.Error("expected IsExcalidraw=true from frontmatter excalidraw-plugin")
	}
	if len(parsed.Aliases) != 1 || parsed.Aliases[0] != "Primary Alias" {
		t.Errorf("aliases = %v, want [Primary Alias]", parsed.Aliases)
	}
	if len(parsed.Headings) != 2 {
		t.Fatalf("headings = %+v, want 2", parsed.Headings)
	}
	if parsed.Headings[0].Text != "Main Title" || parsed.Headings[0].Line != 8 {
		t.Errorf("first heading = %+v, want line 8 Main Title", parsed.Headings[0])
	}
	if parsed.Headings[1].Text != "Real Subheading" || parsed.Headings[1].Level != 2 {
		t.Errorf("second heading = %+v", parsed.Headings[1])
	}
	if len(parsed.Links) != 2 {
		t.Fatalf("links = %+v, want 2", parsed.Links)
	}
	if parsed.Links[1].Target != "Drawing.excalidraw" || parsed.Links[1].Alias != "center" || !parsed.Links[1].Embed {
		t.Errorf("second link = %+v", parsed.Links[1])
	}

	tagSet := make(map[string]bool)
	for _, tag := range parsed.Tags {
		tagSet[tag] = true
	}
	for _, want := range []string{"excalidraw", "project/alpha", "notes/workflow"} {
		if !tagSet[want] {
			t.Errorf("missing expected tag %q in %v", want, parsed.Tags)
		}
	}
	for _, forbidden := range []string{"1", "2025", "fragment", "notatag", "heading-id", "commented-tag", "code-tag"} {
		if tagSet[forbidden] {
			t.Errorf("unexpected tag %q in %v", forbidden, parsed.Tags)
		}
	}
}

func TestIndexSearchResolveBacklinksAndTree(t *testing.T) {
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

	mustWrite("README.md", "# Overview\nRead [[Why Plain Text]] for #obsidian #notes/workflow.\n")
	mustWrite("Why Plain Text.md", "---\naliases: [PlainTextPhilosophy]\n---\nPlain text endures forever.\n")
	mustWrite("Projects/Docs/Feature Flags.md", "# Feature Flags\nRollout strategy.\n")
	mustWrite("Projects/Tickets/API Integration.md", "Check [[Docs/Feature Flags|Feature Flags]] and ![[shot.png]].\n")
	mustWrite("Projects/shot.png", "pngbytes")
	mustWrite("Projects/.obsidian/app.json", `{"vimMode":true}`)
	mustWrite("Work/.obsidian/workspace.json", `{}`)
	mustWrite(".git/HEAD", "ref: refs/heads/master\n")
	mustWrite(".trash/20260101T000000Z/Deleted.md", "should not index\n")
	mustWrite("Interview Prep/System Design/1..md", "")
	if err := os.MkdirAll(filepath.Join(dir, "EmptyFolder"), 0o755); err != nil {
		t.Fatal(err)
	}

	v, err := vault.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()

	idx, err := New(v)
	if err != nil {
		t.Fatal(err)
	}

	// Tree excludes .git, .obsidian (nested too), .trash, and includes EmptyFolder & 1..md.
	tree := idx.Tree()
	if tree.NoteCount != 5 {
		t.Fatalf("NoteCount = %d, want 5", tree.NoteCount)
	}
	var walkTree func(nodes []TreeNode)
	foundEmpty := false
	foundDoubleDot := false
	walkTree = func(nodes []TreeNode) {
		for _, n := range nodes {
			if n.Name == ".obsidian" || n.Name == ".git" || n.Name == ".trash" {
				t.Errorf("ignored dir appeared in tree: %s", n.Path)
			}
			if n.Path == "EmptyFolder" && n.Type == "dir" {
				foundEmpty = true
			}
			if n.Path == "Interview Prep/System Design/1..md" {
				foundDoubleDot = true
			}
			walkTree(n.Children)
		}
	}
	walkTree(tree.Root)
	if !foundEmpty || !foundDoubleDot {
		t.Fatalf("foundEmpty=%t foundDoubleDot=%t", foundEmpty, foundDoubleDot)
	}

	// Ancestor-folder sub-vault resolution (Projects/Tickets -> Projects/Docs/Feature Flags.md).
	res := idx.Resolve("Docs/Feature Flags", "Projects/Tickets/API Integration.md")
	if !res.Found || res.Path != "Projects/Docs/Feature Flags.md" {
		t.Fatalf("Resolve sub-vault link = %+v, want Projects/Docs/Feature Flags.md", res)
	}

	// Backlinks populated on Why Plain Text.md.
	meta := idx.NoteMeta("Why Plain Text.md")
	if len(meta.Backlinks) != 1 || meta.Backlinks[0].Path != "README.md" || meta.Backlinks[0].Line != 2 {
		t.Fatalf("backlinks = %+v, want 1 from README.md:2", meta.Backlinks)
	}

	// Quick switcher alias & fuzzy ranking.
	files := idx.Files("PlainTextPhilosophy")
	if len(files) == 0 || files[0].Path != "Why Plain Text.md" {
		t.Fatalf("Files(alias) = %+v, want Why Plain Text.md first", files)
	}

	// Search multi-word AND + nested tag filter.
	sr := idx.Search("plain text", "notes", 10)
	if len(sr.Results) != 1 || sr.Results[0].Path != "README.md" {
		t.Fatalf("Search = %+v, want README.md", sr.Results)
	}
	if len(sr.Results[0].Matches) == 0 {
		t.Fatal("expected search match snippet")
	}

	// External modification detected via SyncIncremental.
	if err := os.WriteFile(filepath.Join(dir, "External.md"), []byte("# External\n#fresh\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := idx.SyncIncremental(); err != nil {
		t.Fatal(err)
	}
	if r := idx.Resolve("External", ""); !r.Found || r.Path != "External.md" {
		t.Fatalf("SyncIncremental missed external file: %+v", r)
	}
}

func TestSmokeRealVaultReadOnly(t *testing.T) {
	realVault := os.Getenv("OFFSIDIAN_SMOKE_VAULT")
	if realVault == "" {
		t.Skip("OFFSIDIAN_SMOKE_VAULT not set; skipping local vault read-only smoke test")
	}
	if info, err := os.Stat(realVault); err != nil || !info.IsDir() {
		t.Skipf("OFFSIDIAN_SMOKE_VAULT (%s) not present; skipping", realVault)
	}

	v, err := vault.Open(realVault)
	if err != nil {
		t.Fatalf("vault.Open(%s): %v", realVault, err)
	}
	defer v.Close()

	idx, err := New(v)
	if err != nil {
		t.Fatalf("index.New(%s): %v", realVault, err)
	}

	tree := idx.Tree()
	if tree.NoteCount == 0 {
		t.Fatalf("expected non-empty vault at %s", realVault)
	}

	// Verify no .obsidian, .git, or .trash leaked anywhere in tree.
	var checkTree func(nodes []TreeNode)
	checkTree = func(nodes []TreeNode) {
		for _, n := range nodes {
			if n.Name == ".obsidian" || n.Name == ".git" || n.Name == ".trash" {
				t.Errorf("forbidden dir leaked into tree: %s", n.Path)
			}
			checkTree(n.Children)
		}
	}
	checkTree(tree.Root)

	// Verify numeric #1 is NOT indexed as a tag.
	for _, tc := range idx.Tags() {
		if tc.Tag == "1" {
			t.Errorf("numeric tag #1 should not be indexed")
		}
	}
}

func TestIndexConcurrentReadsAndWrites(t *testing.T) {
	dir := t.TempDir()
	v, err := vault.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()

	if _, err := v.WriteNote("Seed.md", "# Seed\n#alpha\n", "", false); err != nil {
		t.Fatal(err)
	}
	idx, err := New(v)
	if err != nil {
		t.Fatal(err)
	}

	done := make(chan struct{})
	for g := 0; g < 4; g++ {
		go func() {
			for {
				select {
				case <-done:
					return
				default:
					_ = idx.Tree()
					_ = idx.Files("seed")
					_ = idx.Search("seed", "", 10)
					_ = idx.Tags()
					_ = idx.Resolve("Seed", "")
				}
			}
		}()
	}

	for i := 0; i < 10; i++ {
		if _, err := v.WriteNote("Seed.md", "# Seed\n#alpha\n#beta\n", "", true); err != nil {
			t.Fatal(err)
		}
		if err := idx.UpdateNote("Seed.md"); err != nil {
			t.Fatal(err)
		}
	}
	close(done)
}
