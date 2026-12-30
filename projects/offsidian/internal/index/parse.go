package index

import (
	"strconv"
	"strings"
	"unicode"
)

// Heading represents a Markdown heading with its 1-based line number.
type Heading struct {
	Level int    `json:"level"`
	Text  string `json:"text"`
	Line  int    `json:"line"`
}

// Link represents an outgoing [[wikilink]] or ![[embed]] in a note.
type Link struct {
	Raw          string `json:"raw"`
	Target       string `json:"target"`
	ResolvedPath string `json:"resolvedPath"`
	Heading      string `json:"heading"`
	Alias        string `json:"alias"`
	Embed        bool   `json:"embed"`

	// Line and Context are used internally when constructing backlinks.
	Line    int    `json:"-"`
	Context string `json:"-"`
}

// Backlink represents an incoming wikilink from another note.
type Backlink struct {
	Path    string `json:"path"`
	Name    string `json:"name"`
	Context string `json:"context"`
	Line    int    `json:"line"`
}

// ParsedNote holds structured metadata extracted from a markdown note.
type ParsedNote struct {
	IsExcalidraw bool
	Frontmatter  map[string]any
	Aliases      []string
	Headings     []Heading
	Links        []Link
	Tags         []string
}

// ParseMarkdown extracts YAML frontmatter, aliases, headings, wikilinks/embeds, tags,
// and Excalidraw detection from markdown note contents. Handles both LF and CRLF.
func ParseMarkdown(relPath, content string) ParsedNote {
	norm := strings.TrimPrefix(content, "\uFEFF")
	norm = strings.ReplaceAll(norm, "\r\n", "\n")
	lines := strings.Split(norm, "\n")

	fm := make(map[string]any)
	startLineIdx := 0

	if len(lines) >= 2 && strings.TrimRight(lines[0], " \t") == "---" {
		for i := 1; i < len(lines); i++ {
			trimmed := strings.TrimRight(lines[i], " \t")
			if trimmed == "---" || trimmed == "..." {
				fm = parseFrontmatterLines(lines[1:i])
				startLineIdx = i + 1
				break
			}
		}
	}

	aliases := extractStringList(fm["aliases"], fm["alias"])
	tagSeen := make(map[string]struct{})
	tags := make([]string, 0)
	addTag := func(raw string) {
		t := strings.TrimPrefix(strings.TrimSpace(raw), "#")
		t = strings.Trim(t, "/")
		if t == "" || !isValidTag(t) {
			return
		}
		key := strings.ToLower(t)
		if _, ok := tagSeen[key]; ok {
			return
		}
		tagSeen[key] = struct{}{}
		tags = append(tags, t)
	}

	for _, t := range extractStringList(fm["tags"], fm["tag"]) {
		// Frontmatter tags can be comma- or space-separated in legacy notes.
		for _, piece := range strings.FieldsFunc(t, func(r rune) bool { return r == ',' || unicode.IsSpace(r) }) {
			addTag(piece)
		}
	}

	_, hasExcalidrawFM := fm["excalidraw-plugin"]
	isExcalidraw := strings.HasSuffix(strings.ToLower(relPath), ".excalidraw.md") || hasExcalidrawFM

	headings := make([]Heading, 0)
	links := make([]Link, 0)

	inFence := false
	var fenceChar byte
	fenceLen := 0
	inComment := false

	for idx := startLineIdx; idx < len(lines); idx++ {
		line := lines[idx]
		lineNum := idx + 1

		// Check fenced code block open/close when not inside a %% comment.
		if !inComment {
			if fChar, fLen, ok := parseFence(line); ok {
				if !inFence {
					inFence = true
					fenceChar = fChar
					fenceLen = fLen
				} else if fChar == fenceChar && fLen >= fenceLen && strings.TrimSpace(line[leadingSpaces(line)+fLen:]) == "" {
					inFence = false
				}
				continue
			}
		}
		if inFence {
			continue
		}

		visible, nextInComment := stripObsidianComments(line, inComment)
		inComment = nextInComment
		if strings.TrimSpace(visible) == "" {
			continue
		}

		// Parse ATX headings (# .. ######).
		if h, ok := parseHeading(visible, lineNum); ok {
			headings = append(headings, h)
		}

		// Scan inline content (outside inline code spans) for wikilinks and tags.
		cleanNoCode := maskInlineCode(visible)
		contextLine := strings.TrimSpace(visible)
		if len(contextLine) > 200 {
			contextLine = contextLine[:200] + "…"
		}

		links = append(links, extractWikilinks(cleanNoCode, lineNum, contextLine)...)

		cleanNoURLs := maskMarkdownLinksAndURLs(cleanNoCode)
		for _, t := range extractInlineTags(cleanNoURLs) {
			addTag(t)
		}
	}

	return ParsedNote{
		IsExcalidraw: isExcalidraw,
		Frontmatter:  fm,
		Aliases:      aliases,
		Headings:     headings,
		Links:        links,
		Tags:         tags,
	}
}

func parseFrontmatterLines(lines []string) map[string]any {
	fm := make(map[string]any)
	var currentListKey string
	var currentList []any

	flushList := func() {
		if currentListKey != "" {
			fm[currentListKey] = currentList
			currentListKey = ""
			currentList = nil
		}
	}

	for _, rawLine := range lines {
		trimmed := strings.TrimSpace(rawLine)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}

		// YAML block sequence item: "  - value"
		if currentListKey != "" && (strings.HasPrefix(trimmed, "- ") || trimmed == "-") {
			item := ""
			if len(trimmed) > 2 {
				item = strings.TrimSpace(trimmed[2:])
			}
			currentList = append(currentList, parseYAMLScalar(item))
			continue
		}

		// Indented continuation of a nested structure — skip cleanly if not a list item.
		if strings.HasPrefix(rawLine, " ") || strings.HasPrefix(rawLine, "\t") {
			continue
		}

		flushList()

		colon := strings.IndexByte(rawLine, ':')
		if colon <= 0 {
			continue
		}
		key := strings.TrimSpace(rawLine[:colon])
		if key == "" {
			continue
		}
		valStr := strings.TrimSpace(rawLine[colon+1:])
		if valStr == "" {
			// Might be followed by block sequence items; record empty list/nil until next line.
			currentListKey = key
			currentList = make([]any, 0)
			continue
		}
		if strings.HasPrefix(valStr, "[") && strings.HasSuffix(valStr, "]") {
			fm[key] = parseYAMLFlowList(valStr[1 : len(valStr)-1])
			continue
		}
		fm[key] = parseYAMLScalar(valStr)
	}

	flushList()
	return fm
}

func parseYAMLFlowList(inner string) []any {
	inner = strings.TrimSpace(inner)
	if inner == "" {
		return []any{}
	}
	var items []any
	var cur strings.Builder
	var quote byte
	escaped := false

	flush := func() {
		s := strings.TrimSpace(cur.String())
		if s != "" {
			items = append(items, parseYAMLScalar(s))
		}
		cur.Reset()
	}

	for i := 0; i < len(inner); i++ {
		ch := inner[i]
		if escaped {
			cur.WriteByte(ch)
			escaped = false
			continue
		}
		if quote != 0 {
			if ch == '\\' && quote == '"' {
				escaped = true
			} else if ch == quote {
				quote = 0
			}
			cur.WriteByte(ch)
			continue
		}
		if ch == '"' || ch == '\'' {
			quote = ch
			cur.WriteByte(ch)
			continue
		}
		if ch == ',' {
			flush()
			continue
		}
		cur.WriteByte(ch)
	}
	flush()
	if items == nil {
		return []any{}
	}
	return items
}

func parseYAMLScalar(s string) any {
	s = strings.TrimSpace(s)
	if len(s) >= 2 && ((s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '\'' && s[len(s)-1] == '\'')) {
		if s[0] == '"' {
			if unq, err := strconv.Unquote(s); err == nil {
				return unq
			}
		}
		return strings.ReplaceAll(s[1:len(s)-1], "''", "'")
	}
	switch strings.ToLower(s) {
	case "true":
		return true
	case "false":
		return false
	case "null", "~":
		return nil
	}
	if i, err := strconv.ParseInt(s, 10, 64); err == nil {
		return i
	}
	if f, err := strconv.ParseFloat(s, 64); err == nil && strings.ContainsAny(s, ".eE") {
		return f
	}
	return s
}

func extractStringList(vals ...any) []string {
	out := make([]string, 0)
	for _, v := range vals {
		if v == nil {
			continue
		}
		switch t := v.(type) {
		case string:
			if s := strings.TrimSpace(t); s != "" {
				out = append(out, s)
			}
		case []any:
			for _, item := range t {
				if s, ok := item.(string); ok {
					if trimmed := strings.TrimSpace(s); trimmed != "" {
						out = append(out, trimmed)
					}
				}
			}
		case []string:
			for _, s := range t {
				if trimmed := strings.TrimSpace(s); trimmed != "" {
					out = append(out, trimmed)
				}
			}
		}
	}
	return out
}

func parseHeading(line string, lineNum int) (Heading, bool) {
	s := strings.TrimLeft(line, " ")
	if len(line)-len(s) > 3 || !strings.HasPrefix(s, "#") {
		return Heading{}, false
	}
	level := 0
	for level < len(s) && s[level] == '#' {
		level++
	}
	if level < 1 || level > 6 || level >= len(s) || (s[level] != ' ' && s[level] != '\t') {
		return Heading{}, false
	}
	text := strings.TrimSpace(s[level+1:])
	// Strip optional closing ATX hashes preceded by whitespace.
	if trimmed := strings.TrimRight(text, "#"); len(trimmed) < len(text) {
		if trimmed == "" || trimmed[len(trimmed)-1] == ' ' || trimmed[len(trimmed)-1] == '\t' {
			text = strings.TrimSpace(trimmed)
		}
	}
	if text == "" {
		return Heading{}, false
	}
	return Heading{Level: level, Text: text, Line: lineNum}, true
}

func extractWikilinks(line string, lineNum int, contextLine string) []Link {
	if !strings.Contains(line, "[[") {
		return nil
	}
	var out []Link
	i := 0
	n := len(line)
	for i < n {
		embed := false
		prefixLen := 0
		if i+2 < n && line[i] == '!' && line[i+1] == '[' && line[i+2] == '[' {
			embed = true
			prefixLen = 3
		} else if i+1 < n && line[i] == '[' && line[i+1] == '[' {
			prefixLen = 2
		}
		if prefixLen == 0 {
			i++
			continue
		}
		closeIdx := strings.Index(line[i+prefixLen:], "]]")
		if closeIdx < 0 {
			break
		}
		inner := line[i+prefixLen : i+prefixLen+closeIdx]
		if strings.Contains(inner, "[[") {
			i += prefixLen
			continue
		}

		raw := line[i : i+prefixLen+closeIdx+2]
		target, heading, alias := splitWikilinkInner(inner)
		if target != "" || heading != "" {
			out = append(out, Link{
				Raw:     raw,
				Target:  target,
				Heading: heading,
				Alias:   alias,
				Embed:   embed,
				Line:    lineNum,
				Context: contextLine,
			})
		}
		i = i + prefixLen + closeIdx + 2
	}
	return out
}

func splitWikilinkInner(inner string) (target, heading, alias string) {
	left := inner
	if pipeIdx := strings.IndexByte(inner, '|'); pipeIdx >= 0 {
		leftEnd := pipeIdx
		if leftEnd > 0 && inner[leftEnd-1] == '\\' {
			leftEnd--
		}
		left = inner[:leftEnd]
		alias = strings.TrimSpace(inner[pipeIdx+1:])
	}
	if hashIdx := strings.IndexByte(left, '#'); hashIdx >= 0 {
		target = strings.TrimSpace(left[:hashIdx])
		heading = strings.TrimSpace(left[hashIdx+1:])
	} else {
		target = strings.TrimSpace(left)
	}
	return target, heading, alias
}

// stripObsidianComments removes %%...%% comments (inline and multi-line).
func stripObsidianComments(line string, inComment bool) (string, bool) {
	if !inComment && !strings.Contains(line, "%%") {
		return line, false
	}
	var b strings.Builder
	b.Grow(len(line))
	i := 0
	for i < len(line) {
		if i+1 < len(line) && line[i] == '%' && line[i+1] == '%' {
			inComment = !inComment
			i += 2
			continue
		}
		if !inComment {
			b.WriteByte(line[i])
		}
		i++
	}
	return b.String(), inComment
}

// maskInlineCode replaces `...` inline code spans with spaces so tags/links inside code are ignored.
func maskInlineCode(line string) string {
	if !strings.ContainsRune(line, '`') {
		return line
	}
	buf := []byte(line)
	n := len(buf)
	for i := 0; i < n; {
		if buf[i] != '`' {
			i++
			continue
		}
		ticks := 0
		for i+ticks < n && buf[i+ticks] == '`' {
			ticks++
		}
		end := -1
		for j := i + ticks; j < n; {
			if buf[j] != '`' {
				j++
				continue
			}
			run := 0
			for j+run < n && buf[j+run] == '`' {
				run++
			}
			if run == ticks {
				end = j
				break
			}
			j += run
		}
		if end != -1 {
			for k := i; k < end+ticks; k++ {
				buf[k] = ' '
			}
			i = end + ticks
		} else {
			i += ticks
		}
	}
	return string(buf)
}

// maskMarkdownLinksAndURLs blanks out (...), [[...]], and http(s)://... URLs so URL fragments (#section)
// and wikilink heading fragments ([[Note#heading]]) are never mistaken for inline #tags.
func maskMarkdownLinksAndURLs(line string) string {
	buf := []byte(line)
	n := len(buf)

	// Blank [[...]] spans.
	for i := 0; i < n-1; i++ {
		if buf[i] == '[' && buf[i+1] == '[' {
			end := strings.Index(string(buf[i+2:]), "]]")
			if end >= 0 {
				for k := i; k < i+2+end+2; k++ {
					buf[k] = ' '
				}
				i += end + 3
			}
		}
	}

	// Blank markdown link targets ](...)
	for i := 0; i < n-1; i++ {
		if buf[i] == ']' && buf[i+1] == '(' {
			depth := 1
			j := i + 2
			for j < n && depth > 0 {
				if buf[j] == '(' {
					depth++
				} else if buf[j] == ')' {
					depth--
				}
				buf[j] = ' '
				j++
			}
			i = j - 1
		}
	}

	// Blank bare URLs (http://, https://, file://, vscode-file://, etc.).
	s := string(buf)
	for i := 0; i < len(s); {
		idx := strings.Index(s[i:], "://")
		if idx < 0 {
			break
		}
		pos := i + idx
		// Walk backward to start of scheme.
		start := pos
		for start > 0 && (isAlphaNum(buf[start-1]) || buf[start-1] == '-' || buf[start-1] == '+' || buf[start-1] == '.') {
			start--
		}
		end := pos + 3
		for end < n && !unicode.IsSpace(rune(buf[end])) && buf[end] != ')' && buf[end] != '>' && buf[end] != '"' && buf[end] != '\'' {
			end++
		}
		for k := start; k < end; k++ {
			buf[k] = ' '
		}
		i = end
	}

	return string(buf)
}

func extractInlineTags(line string) []string {
	if !strings.ContainsRune(line, '#') {
		return nil
	}
	var tags []string
	runes := []rune(line)
	n := len(runes)
	for i := 0; i < n; i++ {
		if runes[i] != '#' {
			continue
		}
		// Must be preceded by start-of-line or whitespace (matches Obsidian tag syntax;
		// avoids matching heading attribute IDs like {#assertions-examples}).
		if i > 0 && !unicode.IsSpace(runes[i-1]) {
			continue
		}
		j := i + 1
		for j < n && isTagRune(runes[j]) {
			j++
		}
		if j == i+1 {
			continue
		}
		candidate := strings.Trim(string(runes[i+1:j]), "/")
		if isValidTag(candidate) {
			tags = append(tags, candidate)
		}
		i = j - 1
	}
	return tags
}

func isTagRune(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_' || r == '-' || r == '/'
}

// isValidTag enforces Obsidian's tag rules: at least one non-digit character
// (so #1 or #2025 are NOT tags), and valid path segments without empty "//".
func isValidTag(tag string) bool {
	if tag == "" || strings.Contains(tag, "//") {
		return false
	}
	hasNonDigit := false
	for _, r := range tag {
		if !isTagRune(r) {
			return false
		}
		if !unicode.IsDigit(r) {
			hasNonDigit = true
		}
	}
	return hasNonDigit
}

func isAlphaNum(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9')
}

func leadingSpaces(line string) int {
	i := 0
	for i < len(line) && line[i] == ' ' {
		i++
	}
	return i
}

func parseFence(line string) (byte, int, bool) {
	spaces := leadingSpaces(line)
	if spaces > 3 || spaces >= len(line) {
		return 0, 0, false
	}
	ch := line[spaces]
	if ch != '`' && ch != '~' {
		return 0, 0, false
	}
	n := 0
	for spaces+n < len(line) && line[spaces+n] == ch {
		n++
	}
	if n < 3 {
		return 0, 0, false
	}
	if ch == '`' && strings.ContainsRune(line[spaces+n:], '`') {
		return 0, 0, false
	}
	return ch, n, true
}
