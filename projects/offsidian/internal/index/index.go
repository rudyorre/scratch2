package index

import (
	"io/fs"
	"path"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/rudyorre/offsidian/internal/vault"
)

const defaultStaleInterval = 2 * time.Second

// TreeNode represents a folder or file in GET /api/tree.
type TreeNode struct {
	Name     string     `json:"name"`
	Path     string     `json:"path"`
	Type     string     `json:"type"`
	Children []TreeNode `json:"children,omitempty"`
	Ext      string     `json:"ext,omitempty"`
	Size     int64      `json:"size,omitempty"`
	Mtime    string     `json:"mtime,omitempty"`
}

// TreeResponse matches GET /api/tree.
type TreeResponse struct {
	Root      []TreeNode `json:"root"`
	NoteCount int        `json:"noteCount"`
	IndexedAt string     `json:"indexedAt"`
}

// FileEntry matches an element of GET /api/files.
type FileEntry struct {
	Path     string   `json:"path"`
	Name     string   `json:"name"`
	Basename string   `json:"basename"`
	Aliases  []string `json:"aliases"`
	Mtime    string   `json:"mtime"`
}

// SearchMatch represents a single matching line snippet in GET /api/search.
type SearchMatch struct {
	Line  int    `json:"line"`
	Text  string `json:"text"`
	Start int    `json:"start"`
	End   int    `json:"end"`
}

// SearchResult represents a matching note in GET /api/search.
type SearchResult struct {
	Path    string        `json:"path"`
	Name    string        `json:"name"`
	Score   int           `json:"score"`
	Matches []SearchMatch `json:"matches"`
}

// SearchResponse matches GET /api/search.
type SearchResponse struct {
	Query   string         `json:"query"`
	Results []SearchResult `json:"results"`
}

// TagCount matches an element of GET /api/tags.
type TagCount struct {
	Tag   string `json:"tag"`
	Count int    `json:"count"`
}

// ResolveResponse matches GET /api/resolve.
type ResolveResponse struct {
	Found      bool     `json:"found"`
	Path       string   `json:"path"`
	Candidates []string `json:"candidates"`
}

// NoteMeta holds parsed metadata & resolved links/backlinks returned alongside GET /api/note.
type NoteMeta struct {
	IsExcalidraw bool
	Frontmatter  map[string]any
	Headings     []Heading
	Links        []Link
	Backlinks    []Backlink
	Tags         []string
}

type fileMeta struct {
	Path  string
	Size  int64
	Mtime time.Time
}

type indexedNote struct {
	Path     string
	Name     string
	Basename string
	Size     int64
	Mtime    time.Time
	Content  string
	Lower    string
	Parsed   ParsedNote
	Links    []Link // resolved outgoing links
}

// Index maintains a thread-safe in-memory index of vault notes, assets, folders, links, backlinks, and tags.
type Index struct {
	v             *vault.Vault
	staleInterval time.Duration

	mu        sync.RWMutex
	notes     map[string]*indexedNote
	assets    map[string]fileMeta
	dirs      map[string]struct{}
	allFiles  []string
	backlinks map[string][]Backlink
	tags      map[string]int
	tagNames  map[string]string // lower -> canonical display name
	indexedAt time.Time
	lastCheck time.Time
}

// New creates and builds an Index for v.
func New(v *vault.Vault) (*Index, error) {
	idx := &Index{
		v:             v,
		staleInterval: defaultStaleInterval,
		notes:         make(map[string]*indexedNote),
		assets:        make(map[string]fileMeta),
		dirs:          make(map[string]struct{}),
		backlinks:     make(map[string][]Backlink),
		tags:          make(map[string]int),
		tagNames:      make(map[string]string),
	}
	if err := idx.Rebuild(); err != nil {
		return nil, err
	}
	return idx, nil
}

// Rebuild performs a full scan of the vault and recomputes all links, backlinks, and tags.
func (idx *Index) Rebuild() error {
	notes := make(map[string]*indexedNote)
	assets := make(map[string]fileMeta)
	dirs := make(map[string]struct{})

	err := idx.v.Walk(func(rel string, d fs.DirEntry) error {
		if d.IsDir() {
			dirs[rel] = struct{}{}
			return nil
		}
		if vault.IsMarkdownPath(rel) {
			data, info, err := idx.v.ReadFileRaw(rel)
			if err != nil {
				return nil // skip unreadable/escaping symlinks safely
			}
			notes[rel] = buildIndexedNote(rel, data, info)
			return nil
		}
		if _, ok := vault.IsViewableAsset(rel); ok {
			_, info, err := idx.v.ReadFileRaw(rel)
			if err != nil {
				return nil
			}
			assets[rel] = fileMeta{
				Path:  rel,
				Size:  info.Size(),
				Mtime: info.ModTime().UTC(),
			}
		}
		return nil
	})
	if err != nil {
		return err
	}

	idx.mu.Lock()
	defer idx.mu.Unlock()
	idx.notes = notes
	idx.assets = assets
	idx.dirs = dirs
	idx.recomputeDerivedLocked()
	now := time.Now().UTC()
	idx.indexedAt = now
	idx.lastCheck = now
	return nil
}

// RefreshIfStale performs a lightweight stat walk if the staleness window has elapsed,
// only re-reading files whose size or mtime changed externally.
func (idx *Index) RefreshIfStale() {
	idx.mu.RLock()
	if time.Since(idx.lastCheck) < idx.staleInterval {
		idx.mu.RUnlock()
		return
	}
	idx.mu.RUnlock()

	_ = idx.SyncIncremental()
}

// SyncIncremental checks the filesystem against indexed metadata and updates only changed entries.
func (idx *Index) SyncIncremental() error {
	// Snapshot current sizes/mtimes under read lock.
	idx.mu.RLock()
	knownNotes := make(map[string]fileMeta, len(idx.notes))
	for p, n := range idx.notes {
		knownNotes[p] = fileMeta{Path: p, Size: n.Size, Mtime: n.Mtime}
	}
	knownAssets := make(map[string]fileMeta, len(idx.assets))
	for p, a := range idx.assets {
		knownAssets[p] = a
	}
	knownDirs := make(map[string]struct{}, len(idx.dirs))
	for d := range idx.dirs {
		knownDirs[d] = struct{}{}
	}
	idx.mu.RUnlock()

	seenNotes := make(map[string]struct{}, len(knownNotes))
	seenAssets := make(map[string]struct{}, len(knownAssets))
	newDirs := make(map[string]struct{}, len(knownDirs))

	updatedNotes := make(map[string]*indexedNote)
	updatedAssets := make(map[string]fileMeta)
	changed := false

	err := idx.v.Walk(func(rel string, d fs.DirEntry) error {
		if d.IsDir() {
			newDirs[rel] = struct{}{}
			if _, ok := knownDirs[rel]; !ok {
				changed = true
			}
			return nil
		}
		isMD := vault.IsMarkdownPath(rel)
		_, isAsset := vault.IsViewableAsset(rel)
		if !isMD && !isAsset {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return nil
		}
		// Resolve symlink target size/mtime via os.Root (which blocks escapes).
		if d.Type()&fs.ModeSymlink != 0 {
			data, statInfo, err := idx.v.ReadFileRaw(rel)
			if err != nil {
				return nil
			}
			if isMD {
				seenNotes[rel] = struct{}{}
				prev, ok := knownNotes[rel]
				if !ok || prev.Size != int64(len(data)) || !prev.Mtime.Equal(statInfo.ModTime().UTC()) {
					updatedNotes[rel] = buildIndexedNote(rel, data, statInfo)
					changed = true
				}
			} else {
				seenAssets[rel] = struct{}{}
				prev, ok := knownAssets[rel]
				if !ok || prev.Size != statInfo.Size() || !prev.Mtime.Equal(statInfo.ModTime().UTC()) {
					updatedAssets[rel] = fileMeta{Path: rel, Size: statInfo.Size(), Mtime: statInfo.ModTime().UTC()}
					changed = true
				}
			}
			return nil
		}

		mtime := info.ModTime().UTC()
		size := info.Size()
		if isMD {
			seenNotes[rel] = struct{}{}
			prev, ok := knownNotes[rel]
			if !ok || prev.Size != size || !prev.Mtime.Equal(mtime) {
				data, statInfo, err := idx.v.ReadFileRaw(rel)
				if err != nil {
					return nil
				}
				updatedNotes[rel] = buildIndexedNote(rel, data, statInfo)
				changed = true
			}
		} else {
			seenAssets[rel] = struct{}{}
			prev, ok := knownAssets[rel]
			if !ok || prev.Size != size || !prev.Mtime.Equal(mtime) {
				updatedAssets[rel] = fileMeta{Path: rel, Size: size, Mtime: mtime}
				changed = true
			}
		}
		return nil
	})
	if err != nil {
		return err
	}

	if len(newDirs) != len(knownDirs) || len(seenNotes) != len(knownNotes) || len(seenAssets) != len(knownAssets) {
		changed = true
	}

	idx.mu.Lock()
	defer idx.mu.Unlock()
	now := time.Now().UTC()
	idx.lastCheck = now
	if !changed {
		return nil
	}

	for p := range idx.notes {
		if _, ok := seenNotes[p]; !ok {
			delete(idx.notes, p)
		}
	}
	for p, n := range updatedNotes {
		idx.notes[p] = n
	}
	for p := range idx.assets {
		if _, ok := seenAssets[p]; !ok {
			delete(idx.assets, p)
		}
	}
	for p, a := range updatedAssets {
		idx.assets[p] = a
	}
	idx.dirs = newDirs
	idx.recomputeDerivedLocked()
	idx.indexedAt = now
	return nil
}

// UpdateNote immediately re-indexes a single note after a write.
func (idx *Index) UpdateNote(rel string) error {
	data, info, err := idx.v.ReadFileRaw(rel)
	if err != nil {
		return err
	}
	note := buildIndexedNote(rel, data, info)

	idx.mu.Lock()
	defer idx.mu.Unlock()
	idx.notes[rel] = note
	// Ensure ancestor directories are tracked for the tree.
	for d := path.Dir(rel); d != "." && d != ""; d = path.Dir(d) {
		idx.dirs[d] = struct{}{}
	}
	idx.recomputeDerivedLocked()
	now := time.Now().UTC()
	idx.indexedAt = now
	idx.lastCheck = now
	return nil
}

// UpdateAsset immediately indexes a newly uploaded asset.
func (idx *Index) UpdateAsset(rel string, size int64, mtime time.Time) {
	idx.mu.Lock()
	defer idx.mu.Unlock()
	idx.assets[rel] = fileMeta{Path: rel, Size: size, Mtime: mtime.UTC()}
	for d := path.Dir(rel); d != "." && d != ""; d = path.Dir(d) {
		idx.dirs[d] = struct{}{}
	}
	idx.recomputeDerivedLocked()
	now := time.Now().UTC()
	idx.indexedAt = now
	idx.lastCheck = now
}

// AddDir records a newly created folder and its parents.
func (idx *Index) AddDir(rel string) {
	idx.mu.Lock()
	defer idx.mu.Unlock()
	for d := rel; d != "." && d != ""; d = path.Dir(d) {
		idx.dirs[d] = struct{}{}
	}
	now := time.Now().UTC()
	idx.indexedAt = now
	idx.lastCheck = now
}

// RemovePath removes a deleted file or folder from the index.
func (idx *Index) RemovePath(rel string) {
	idx.mu.Lock()
	defer idx.mu.Unlock()
	delete(idx.notes, rel)
	delete(idx.assets, rel)
	delete(idx.dirs, rel)
	prefix := rel + "/"
	for p := range idx.notes {
		if strings.HasPrefix(p, prefix) {
			delete(idx.notes, p)
		}
	}
	for p := range idx.assets {
		if strings.HasPrefix(p, prefix) {
			delete(idx.assets, p)
		}
	}
	for d := range idx.dirs {
		if strings.HasPrefix(d, prefix) {
			delete(idx.dirs, d)
		}
	}
	idx.recomputeDerivedLocked()
	now := time.Now().UTC()
	idx.indexedAt = now
	idx.lastCheck = now
}

func buildIndexedNote(rel string, data []byte, info fs.FileInfo) *indexedNote {
	content := string(data)
	name := path.Base(rel)
	basename := name
	if strings.HasSuffix(strings.ToLower(name), ".md") {
		basename = name[:len(name)-3]
	}
	parsed := ParseMarkdown(rel, content)
	return &indexedNote{
		Path:     rel,
		Name:     name,
		Basename: basename,
		Size:     int64(len(data)),
		Mtime:    info.ModTime().UTC(),
		Content:  content,
		Lower:    strings.ToLower(content),
		Parsed:   parsed,
	}
}

func (idx *Index) recomputeDerivedLocked() {
	allFiles := make([]string, 0, len(idx.notes)+len(idx.assets))
	for p := range idx.notes {
		allFiles = append(allFiles, p)
	}
	for p := range idx.assets {
		allFiles = append(allFiles, p)
	}
	sort.Strings(allFiles)
	idx.allFiles = allFiles

	backlinks := make(map[string][]Backlink)
	tags := make(map[string]int)
	tagNames := make(map[string]string)

	// Iterate in deterministic sorted order for stable backlink ordering & canonical tag names.
	notePaths := make([]string, 0, len(idx.notes))
	for p := range idx.notes {
		notePaths = append(notePaths, p)
	}
	sort.Strings(notePaths)

	for _, p := range notePaths {
		n := idx.notes[p]
		for _, t := range n.Parsed.Tags {
			lt := strings.ToLower(t)
			tags[lt]++
			if _, ok := tagNames[lt]; !ok {
				tagNames[lt] = t
			}
		}

		resolvedLinks := make([]Link, len(n.Parsed.Links))
		for i, l := range n.Parsed.Links {
			if l.Target == "" {
				// Self-link [[#Heading]]
				l.ResolvedPath = n.Path
			} else {
				cands := vault.ResolveLinkTarget(l.Target, n.Path, allFiles)
				if len(cands) > 0 {
					l.ResolvedPath = cands[0]
				}
			}
			resolvedLinks[i] = l
			if l.ResolvedPath != "" && l.ResolvedPath != n.Path {
				backlinks[l.ResolvedPath] = append(backlinks[l.ResolvedPath], Backlink{
					Path:    n.Path,
					Name:    n.Name,
					Context: l.Context,
					Line:    l.Line,
				})
			}
		}
		n.Links = resolvedLinks
	}

	idx.backlinks = backlinks
	idx.tags = tags
	idx.tagNames = tagNames
}

// NoteMeta returns parsed metadata, resolved links, and backlinks for a note.
// When diskContent is provided and differs from the indexed copy (e.g. a recent external edit),
// it parses diskContent directly so headings, frontmatter, links, and tags match the returned body.
func (idx *Index) NoteMeta(rel string, diskContent ...string) NoteMeta {
	idx.RefreshIfStale()

	idx.mu.RLock()
	defer idx.mu.RUnlock()

	n, ok := idx.notes[rel]
	hasDisk := len(diskContent) > 0
	if !ok || (hasDisk && n.Content != diskContent[0]) {
		body := ""
		if hasDisk {
			body = diskContent[0]
		}
		parsed := ParseMarkdown(rel, body)
		links := make([]Link, len(parsed.Links))
		for i, l := range parsed.Links {
			if l.Target == "" {
				l.ResolvedPath = rel
			} else if cands := vault.ResolveLinkTarget(l.Target, rel, idx.allFiles); len(cands) > 0 {
				l.ResolvedPath = cands[0]
			}
			links[i] = l
		}
		return NoteMeta{
			IsExcalidraw: parsed.IsExcalidraw,
			Frontmatter:  cloneMap(parsed.Frontmatter),
			Headings:     nonNilSlice(parsed.Headings),
			Links:        nonNilSlice(links),
			Backlinks:    nonNilSlice(idx.backlinks[rel]),
			Tags:         nonNilSlice(parsed.Tags),
		}
	}

	return NoteMeta{
		IsExcalidraw: n.Parsed.IsExcalidraw,
		Frontmatter:  cloneMap(n.Parsed.Frontmatter),
		Headings:     cloneSlice(n.Parsed.Headings),
		Links:        cloneSlice(n.Links),
		Backlinks:    cloneSlice(idx.backlinks[rel]),
		Tags:         cloneSlice(n.Parsed.Tags),
	}
}

// Tree builds the sorted directory tree of vault notes and viewable assets.
func (idx *Index) Tree() TreeResponse {
	idx.RefreshIfStale()

	idx.mu.RLock()
	defer idx.mu.RUnlock()

	type dirBuilder struct {
		node     TreeNode
		subDirs  map[string]*dirBuilder
		files    []TreeNode
	}

	root := &dirBuilder{subDirs: make(map[string]*dirBuilder)}
	ensureDir := func(relDir string) *dirBuilder {
		if relDir == "" || relDir == "." {
			return root
		}
		cur := root
		parts := strings.Split(relDir, "/")
		for i, part := range parts {
			next, ok := cur.subDirs[part]
			if !ok {
				p := strings.Join(parts[:i+1], "/")
				next = &dirBuilder{
					node: TreeNode{
						Name: part,
						Path: p,
						Type: "dir",
					},
					subDirs: make(map[string]*dirBuilder),
				}
				cur.subDirs[part] = next
			}
			cur = next
		}
		return cur
	}

	for d := range idx.dirs {
		ensureDir(d)
	}
	for _, n := range idx.notes {
		parent := ensureDir(path.Dir(n.Path))
		parent.files = append(parent.files, TreeNode{
			Name:  n.Name,
			Path:  n.Path,
			Type:  "file",
			Ext:   strings.ToLower(path.Ext(n.Name)),
			Size:  n.Size,
			Mtime: n.Mtime.Format(time.RFC3339),
		})
	}
	for _, a := range idx.assets {
		parent := ensureDir(path.Dir(a.Path))
		name := path.Base(a.Path)
		parent.files = append(parent.files, TreeNode{
			Name:  name,
			Path:  a.Path,
			Type:  "file",
			Ext:   strings.ToLower(path.Ext(name)),
			Size:  a.Size,
			Mtime: a.Mtime.Format(time.RFC3339),
		})
	}

	var finalize func(db *dirBuilder) []TreeNode
	finalize = func(db *dirBuilder) []TreeNode {
		dirList := make([]*dirBuilder, 0, len(db.subDirs))
		for _, sub := range db.subDirs {
			dirList = append(dirList, sub)
		}
		sort.Slice(dirList, func(i, j int) bool {
			li, lj := strings.ToLower(dirList[i].node.Name), strings.ToLower(dirList[j].node.Name)
			if li != lj {
				return li < lj
			}
			return dirList[i].node.Name < dirList[j].node.Name
		})
		sort.Slice(db.files, func(i, j int) bool {
			li, lj := strings.ToLower(db.files[i].Name), strings.ToLower(db.files[j].Name)
			if li != lj {
				return li < lj
			}
			return db.files[i].Name < db.files[j].Name
		})

		out := make([]TreeNode, 0, len(dirList)+len(db.files))
		for _, sub := range dirList {
			node := sub.node
			node.Children = finalize(sub)
			out = append(out, node)
		}
		out = append(out, db.files...)
		return out
	}

	return TreeResponse{
		Root:      finalize(root),
		NoteCount: len(idx.notes),
		IndexedAt: idx.indexedAt.Format(time.RFC3339),
	}
}

// Files returns notes ranked for Quick Switcher and [[wikilink]] autocomplete.
func (idx *Index) Files(query string) []FileEntry {
	idx.RefreshIfStale()

	idx.mu.RLock()
	defer idx.mu.RUnlock()

	q := strings.ToLower(strings.TrimSpace(query))

	type scored struct {
		entry FileEntry
		score int
		mtime time.Time
	}

	list := make([]scored, 0, len(idx.notes))
	for _, n := range idx.notes {
		score := 0
		if q != "" {
			score = scoreFileMatch(q, n)
			if score <= 0 {
				continue
			}
		}
		list = append(list, scored{
			entry: FileEntry{
				Path:     n.Path,
				Name:     n.Name,
				Basename: n.Basename,
				Aliases:  cloneSlice(n.Parsed.Aliases),
				Mtime:    n.Mtime.Format(time.RFC3339),
			},
			score: score,
			mtime: n.Mtime,
		})
	}

	sort.Slice(list, func(i, j int) bool {
		if list[i].score != list[j].score {
			return list[i].score > list[j].score
		}
		if q == "" {
			if !list[i].mtime.Equal(list[j].mtime) {
				return list[i].mtime.After(list[j].mtime)
			}
		} else {
			if len(list[i].entry.Path) != len(list[j].entry.Path) {
				return len(list[i].entry.Path) < len(list[j].entry.Path)
			}
		}
		return strings.ToLower(list[i].entry.Path) < strings.ToLower(list[j].entry.Path)
	})

	out := make([]FileEntry, len(list))
	for i, s := range list {
		out[i] = s.entry
	}
	return out
}

func scoreFileMatch(q string, n *indexedNote) int {
	lBase := strings.ToLower(n.Basename)
	lPath := strings.ToLower(n.Path)

	best := 0
	if lBase == q {
		best = 1000
	} else if strings.HasPrefix(lBase, q) {
		best = 850
	} else if idx := strings.Index(lBase, q); idx >= 0 {
		best = 700 - idx
		if idx > 0 && (lBase[idx-1] == ' ' || lBase[idx-1] == '-' || lBase[idx-1] == '_') {
			best += 50
		}
	} else if idx := strings.Index(lPath, q); idx >= 0 {
		best = 500 - idx
	} else if s := fuzzySubsequenceScore(q, lBase); s > 0 {
		best = 300 + s
	} else if s := fuzzySubsequenceScore(q, lPath); s > 0 {
		best = 150 + s
	}

	for _, alias := range n.Parsed.Aliases {
		la := strings.ToLower(alias)
		s := 0
		if la == q {
			s = 900
		} else if strings.HasPrefix(la, q) {
			s = 780
		} else if strings.Contains(la, q) {
			s = 650
		} else if fs := fuzzySubsequenceScore(q, la); fs > 0 {
			s = 260 + fs
		}
		if s > best {
			best = s
		}
	}
	return best
}

func fuzzySubsequenceScore(q, target string) int {
	qi := 0
	qRunes := []rune(q)
	if len(qRunes) == 0 {
		return 0
	}
	score := 0
	consecutive := 0
	var prev rune
	for i, r := range target {
		if r == qRunes[qi] {
			score += 10
			if consecutive > 0 {
				score += 15
			}
			if i == 0 || prev == ' ' || prev == '/' || prev == '-' || prev == '_' {
				score += 20
			}
			consecutive++
			qi++
			if qi == len(qRunes) {
				return score
			}
		} else {
			consecutive = 0
		}
		prev = r
	}
	return 0
}

// Search performs case-insensitive multi-word AND full-text + filename + tag search.
func (idx *Index) Search(query, tag string, limit int) SearchResponse {
	idx.RefreshIfStale()

	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}

	trimmedQuery := strings.TrimSpace(query)
	terms := strings.Fields(strings.ToLower(trimmedQuery))
	tagFilter := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(tag), "#"))

	idx.mu.RLock()
	defer idx.mu.RUnlock()

	if len(terms) == 0 && tagFilter == "" {
		return SearchResponse{Query: trimmedQuery, Results: []SearchResult{}}
	}

	results := make([]SearchResult, 0)
	for _, n := range idx.notes {
		if tagFilter != "" && !noteMatchesTag(n, tagFilter) {
			continue
		}

		lPath := strings.ToLower(n.Path)
		lBase := strings.ToLower(n.Basename)

		// All query terms must match somewhere in filename/path/aliases/tags/content.
		matchedAll := true
		score := 0
		if tagFilter != "" {
			score += 20
		}

		for _, term := range terms {
			inBase := strings.Contains(lBase, term)
			inPath := strings.Contains(lPath, term)
			inContent := strings.Contains(n.Lower, term)
			inAlias := false
			for _, a := range n.Parsed.Aliases {
				if strings.Contains(strings.ToLower(a), term) {
					inAlias = true
					break
				}
			}
			inTag := false
			for _, t := range n.Parsed.Tags {
				if strings.Contains(strings.ToLower(t), term) {
					inTag = true
					break
				}
			}

			if !inBase && !inPath && !inContent && !inAlias && !inTag {
				matchedAll = false
				break
			}
			if lBase == term {
				score += 120
			} else if inBase {
				score += 60
			} else if inPath {
				score += 30
			}
			if inAlias {
				score += 50
			}
			if inTag {
				score += 30
			}
			if inContent {
				score += 20
			}
		}
		if !matchedAll {
			continue
		}

		matches := make([]SearchMatch, 0)
		if len(terms) > 0 {
			norm := strings.ReplaceAll(n.Content, "\r\n", "\n")
			lines := strings.Split(norm, "\n")
			for i, line := range lines {
				lowerLine := strings.ToLower(line)
				bestPos := -1
				bestTermLen := 0
				lineHits := 0
				for _, term := range terms {
					if pos := strings.Index(lowerLine, term); pos >= 0 {
						lineHits++
						if bestPos == -1 || pos < bestPos {
							bestPos = pos
							bestTermLen = len(term)
						}
					}
				}
				if bestPos >= 0 {
					score += 5 * lineHits
					if len(matches) < 5 {
						snippet, start, end := makeMatchSnippet(line, bestPos, bestTermLen)
						matches = append(matches, SearchMatch{
							Line:  i + 1,
							Text:  snippet,
							Start: start,
							End:   end,
						})
					}
				}
			}
		}

		results = append(results, SearchResult{
			Path:    n.Path,
			Name:    n.Name,
			Score:   score,
			Matches: matches,
		})
	}

	sort.Slice(results, func(i, j int) bool {
		if results[i].Score != results[j].Score {
			return results[i].Score > results[j].Score
		}
		return strings.ToLower(results[i].Path) < strings.ToLower(results[j].Path)
	})

	if len(results) > limit {
		results = results[:limit]
	}
	return SearchResponse{
		Query:   trimmedQuery,
		Results: results,
	}
}

func noteMatchesTag(n *indexedNote, tagFilter string) bool {
	for _, t := range n.Parsed.Tags {
		lt := strings.ToLower(t)
		if lt == tagFilter || strings.HasPrefix(lt, tagFilter+"/") {
			return true
		}
	}
	return false
}

// makeMatchSnippet produces a bounded snippet around a byte match offset in line,
// returning rune offsets (UTF-8 character indices) for safe frontend slicing.
func makeMatchSnippet(line string, bytePos, byteLen int) (string, int, int) {
	// Convert byte offset from strings.ToLower(line) safely to rune indices in line.
	// Note: for standard text ToLower preserves byte positions; guard bounds defensively.
	if bytePos > len(line) {
		bytePos = len(line)
	}
	endByte := bytePos + byteLen
	if endByte > len(line) {
		endByte = len(line)
	}

	// Ensure valid UTF-8 boundaries.
	for bytePos > 0 && !utf8.RuneStart(line[bytePos]) {
		bytePos--
	}
	for endByte < len(line) && !utf8.RuneStart(line[endByte]) {
		endByte++
	}

	runes := []rune(line)
	matchStart := utf8.RuneCountInString(line[:bytePos])
	matchEnd := utf8.RuneCountInString(line[:endByte])

	const maxWindow = 180
	winStart := 0
	winEnd := len(runes)
	prefix := ""
	suffix := ""

	if len(runes) > maxWindow {
		winStart = matchStart - 60
		if winStart < 0 {
			winStart = 0
		}
		winEnd = winStart + maxWindow
		if winEnd > len(runes) {
			winEnd = len(runes)
			winStart = max(0, winEnd-maxWindow)
		}
		if winStart > 0 {
			prefix = "…"
		}
		if winEnd < len(runes) {
			suffix = "…"
		}
	}

	snippet := prefix + string(runes[winStart:winEnd]) + suffix
	offset := utf8.RuneCountInString(prefix)
	s := matchStart - winStart + offset
	e := matchEnd - winStart + offset
	if s < 0 {
		s = 0
	}
	if e < s {
		e = s
	}
	return snippet, s, e
}

// Tags returns all tags sorted by descending count, then ascending name.
func (idx *Index) Tags() []TagCount {
	idx.RefreshIfStale()

	idx.mu.RLock()
	defer idx.mu.RUnlock()

	out := make([]TagCount, 0, len(idx.tags))
	for lt, count := range idx.tags {
		out = append(out, TagCount{
			Tag:   idx.tagNames[lt],
			Count: count,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Count != out[j].Count {
			return out[i].Count > out[j].Count
		}
		return strings.ToLower(out[i].Tag) < strings.ToLower(out[j].Tag)
	})
	return out
}

// Resolve resolves an Obsidian wikilink/embed target using indexed vault files.
func (idx *Index) Resolve(target, fromPath string) ResolveResponse {
	idx.RefreshIfStale()

	idx.mu.RLock()
	allFiles := idx.allFiles
	idx.mu.RUnlock()

	cands := vault.ResolveLinkTarget(target, fromPath, allFiles)
	if len(cands) == 0 {
		return ResolveResponse{Found: false, Path: "", Candidates: []string{}}
	}
	return ResolveResponse{
		Found:      true,
		Path:       cands[0],
		Candidates: cands,
	}
}

func cloneMap(m map[string]any) map[string]any {
	out := make(map[string]any, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

func cloneSlice[T any](s []T) []T {
	if len(s) == 0 {
		return []T{}
	}
	out := make([]T, len(s))
	copy(out, s)
	return out
}

func nonNilSlice[T any](s []T) []T {
	if s == nil {
		return []T{}
	}
	return s
}
