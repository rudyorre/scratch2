package vault

import (
	"bytes"
	"errors"
	"io/fs"
	"path"
	"sort"
	"strings"
)

// Rename moves a file or folder within the vault. When updateLinks is true,
// [[wikilinks]] and ![[embeds]] across vault markdown files targeting the moved file(s)
// are rewritten atomically while preserving headings, block refs, aliases, CRLF, and code blocks.
func (v *Vault) Rename(from, to string, updateLinks bool) ([]string, error) {
	cleanFrom, err := ValidatePath(strings.TrimSuffix(from, "/"))
	if err != nil {
		return nil, err
	}
	cleanTo, err := ValidatePath(strings.TrimSuffix(to, "/"))
	if err != nil {
		return nil, err
	}
	if cleanFrom == cleanTo {
		return nil, ErrInvalidPath
	}
	if strings.HasPrefix(cleanTo, cleanFrom+"/") {
		return nil, ErrInvalidPath
	}

	v.mu.Lock()
	defer v.mu.Unlock()

	srcInfo, err := v.root.Stat(cleanFrom)
	if err != nil {
		return nil, mapRootErr(err)
	}
	if _, err := v.root.Lstat(cleanTo); err == nil {
		return nil, ErrAlreadyExists
	} else if !errors.Is(err, fs.ErrNotExist) {
		return nil, mapRootErr(err)
	}

	// Snapshot vault file list before rename for accurate link resolution.
	var preFiles []string
	moved := make(map[string]string) // oldPath -> newPath
	if updateLinks {
		if err := v.Walk(func(rel string, d fs.DirEntry) error {
			if d.IsDir() {
				return nil
			}
			if IsMarkdownPath(rel) {
				preFiles = append(preFiles, rel)
			} else if _, ok := IsViewableAsset(rel); ok {
				preFiles = append(preFiles, rel)
			}
			return nil
		}); err != nil {
			return nil, err
		}

		if srcInfo.IsDir() {
			prefix := cleanFrom + "/"
			for _, f := range preFiles {
				if strings.HasPrefix(f, prefix) {
					moved[f] = cleanTo + "/" + strings.TrimPrefix(f, prefix)
				}
			}
		} else {
			moved[cleanFrom] = cleanTo
		}
	}

	if parent := path.Dir(cleanTo); parent != "." && parent != "" {
		if err := v.root.MkdirAll(parent, 0o755); err != nil {
			return nil, mapRootErr(err)
		}
	}
	if err := v.root.Rename(cleanFrom, cleanTo); err != nil {
		return nil, mapRootErr(err)
	}

	updated := []string{}
	if !updateLinks || len(moved) == 0 {
		return updated, nil
	}

	// Build post-rename file list and basename frequency map so we know when shortest-path is unambiguous.
	postFiles := make([]string, 0, len(preFiles))
	postBaseCounts := make(map[string]int, len(preFiles))
	for _, f := range preFiles {
		nf := f
		if mapped, ok := moved[f]; ok {
			nf = mapped
		}
		postFiles = append(postFiles, nf)
		key := strings.ToLower(stripMDExt(path.Base(nf)))
		postBaseCounts[key]++
	}

	// Map post-rename markdown path -> pre-rename path for resolving existing links relative to their old location.
	for _, oldRel := range preFiles {
		newRel := oldRel
		if mapped, ok := moved[oldRel]; ok {
			newRel = mapped
		}
		if !IsMarkdownPath(newRel) {
			continue
		}

		info, err := v.root.Stat(newRel)
		if err != nil {
			continue
		}
		raw, err := v.root.ReadFile(newRel)
		if err != nil {
			continue
		}

		rewritten, changed := rewriteMarkdownLinks(string(raw), oldRel, preFiles, moved, postBaseCounts)
		if !changed {
			continue
		}

		out := rewritten
		if bytes.Contains(raw, []byte("\r\n")) {
			out = strings.ReplaceAll(strings.ReplaceAll(out, "\r\n", "\n"), "\n", "\r\n")
		}
		perm := info.Mode().Perm()
		if perm == 0 {
			perm = 0o644
		}
		if err := v.atomicWriteLocked(newRel, []byte(out), perm); err != nil {
			return updated, err
		}
		updated = append(updated, newRel)
	}

	sort.Strings(updated)
	return updated, nil
}

func stripMDExt(name string) string {
	if strings.HasSuffix(strings.ToLower(name), ".md") {
		return name[:len(name)-3]
	}
	return name
}

// rewriteMarkdownLinks rewrites [[wikilinks]] and ![[embeds]] targeting moved files,
// skipping fenced code blocks (``` / ~~~) and inline code spans (`...`).
func rewriteMarkdownLinks(content, fromOldPath string, preFiles []string, moved map[string]string, postBaseCounts map[string]int) (string, bool) {
	hasCRLF := strings.Contains(content, "\r\n")
	norm := strings.ReplaceAll(content, "\r\n", "\n")
	lines := strings.Split(norm, "\n")

	changed := false
	inFence := false
	var fenceChar byte
	fenceLen := 0

	for i, line := range lines {
		if fChar, fLen, ok := parseFenceLine(line); ok {
			if !inFence {
				inFence = true
				fenceChar = fChar
				fenceLen = fLen
			} else if fChar == fenceChar && fLen >= fenceLen && strings.TrimSpace(line[leadingSpaces(line)+fLen:]) == "" {
				inFence = false
			}
			continue
		}
		if inFence {
			continue
		}

		newLine, lineChanged := rewriteLineLinks(line, fromOldPath, preFiles, moved, postBaseCounts)
		if lineChanged {
			lines[i] = newLine
			changed = true
		}
	}

	if !changed {
		return content, false
	}
	res := strings.Join(lines, "\n")
	if hasCRLF {
		res = strings.ReplaceAll(res, "\n", "\r\n")
	}
	return res, true
}

func rewriteLineLinks(line, fromOldPath string, preFiles []string, moved map[string]string, postBaseCounts map[string]int) (string, bool) {
	if !strings.Contains(line, "[[") {
		return line, false
	}

	var b strings.Builder
	b.Grow(len(line))
	changed := false

	i := 0
	n := len(line)
	for i < n {
		// Skip inline code spans (`...` or ``...``).
		if line[i] == '`' {
			ticks := 0
			for i+ticks < n && line[i+ticks] == '`' {
				ticks++
			}
			end := findClosingTicks(line, i+ticks, ticks)
			if end != -1 {
				b.WriteString(line[i : end+ticks])
				i = end + ticks
				continue
			}
			b.WriteString(line[i : i+ticks])
			i += ticks
			continue
		}

		// Match ![[...]] or [[...]].
		prefixLen := 0
		if i+2 < n && line[i] == '!' && line[i+1] == '[' && line[i+2] == '[' {
			prefixLen = 3
		} else if i+1 < n && line[i] == '[' && line[i+1] == '[' {
			prefixLen = 2
		}

		if prefixLen > 0 {
			closeIdx := strings.Index(line[i+prefixLen:], "]]")
			if closeIdx >= 0 {
				inner := line[i+prefixLen : i+prefixLen+closeIdx]
				if !strings.Contains(inner, "[[") {
					newInner, ok := rewriteWikilinkInner(inner, fromOldPath, preFiles, moved, postBaseCounts)
					if ok {
						b.WriteString(line[i : i+prefixLen])
						b.WriteString(newInner)
						b.WriteString("]]")
						changed = true
						i = i + prefixLen + closeIdx + 2
						continue
					}
				}
			}
		}

		b.WriteByte(line[i])
		i++
	}

	if !changed {
		return line, false
	}
	return b.String(), true
}

func rewriteWikilinkInner(inner, fromOldPath string, preFiles []string, moved map[string]string, postBaseCounts map[string]int) (string, bool) {
	// Split alias part (preserve leading spaces before | and everything from | onward verbatim).
	leftPart := inner
	aliasSuffix := ""
	if pipeIdx := findAliasSeparator(inner); pipeIdx >= 0 {
		// Preserve any spaces right before | (or \|) as part of suffix.
		sepStart := pipeIdx
		if sepStart > 0 && inner[sepStart-1] == '\\' {
			sepStart--
		}
		trimLeftEnd := sepStart
		for trimLeftEnd > 0 && (inner[trimLeftEnd-1] == ' ' || inner[trimLeftEnd-1] == '\t') {
			trimLeftEnd--
		}
		leftPart = inner[:trimLeftEnd]
		aliasSuffix = inner[trimLeftEnd:]
	}

	// Split #heading or #^block suffix.
	targetRaw := leftPart
	subpathSuffix := ""
	if hashIdx := strings.IndexByte(leftPart, '#'); hashIdx >= 0 {
		targetRaw = leftPart[:hashIdx]
		subpathSuffix = leftPart[hashIdx:]
	}

	leadWS := ""
	trimmedTarget := strings.TrimLeft(targetRaw, " \t")
	if len(trimmedTarget) < len(targetRaw) {
		leadWS = targetRaw[:len(targetRaw)-len(trimmedTarget)]
	}
	trimmedTarget = strings.TrimRight(trimmedTarget, " \t")
	if trimmedTarget == "" {
		// Self-link like [[#Heading]]
		return inner, false
	}

	candidates := ResolveLinkTarget(trimmedTarget, fromOldPath, preFiles)
	if len(candidates) == 0 {
		return inner, false
	}
	resolvedOld := candidates[0]
	resolvedNew, wasMoved := moved[resolvedOld]
	if !wasMoved {
		return inner, false
	}

	newTarget := formatNewLinkTarget(trimmedTarget, resolvedNew, postBaseCounts)
	if newTarget == trimmedTarget {
		return inner, false
	}
	return leadWS + newTarget + subpathSuffix + aliasSuffix, true
}

func formatNewLinkTarget(oldTarget, newRelPath string, postBaseCounts map[string]int) string {
	hadExplicitMD := strings.HasSuffix(strings.ToLower(oldTarget), ".md")
	hadSlash := strings.Contains(oldTarget, "/")
	isMD := IsMarkdownPath(newRelPath)

	base := path.Base(newRelPath)
	baseKey := strings.ToLower(stripMDExt(base))
	uniqueBase := postBaseCounts[baseKey] <= 1

	var chosen string
	if !hadSlash && uniqueBase {
		chosen = base
	} else {
		chosen = newRelPath
	}

	if isMD && !hadExplicitMD {
		chosen = stripMDExt(chosen)
	}
	return chosen
}

func findAliasSeparator(s string) int {
	return strings.IndexByte(s, '|')
}

func leadingSpaces(line string) int {
	i := 0
	for i < len(line) && line[i] == ' ' {
		i++
	}
	return i
}

func parseFenceLine(line string) (byte, int, bool) {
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
	// Backtick fence info string cannot contain backticks per CommonMark.
	if ch == '`' && strings.ContainsRune(line[spaces+n:], '`') {
		return 0, 0, false
	}
	return ch, n, true
}

func findClosingTicks(line string, start, ticks int) int {
	for i := start; i < len(line); i++ {
		if line[i] != '`' {
			continue
		}
		run := 0
		for i+run < len(line) && line[i+run] == '`' {
			run++
		}
		if run == ticks {
			return i
		}
		i += run - 1
	}
	return -1
}
