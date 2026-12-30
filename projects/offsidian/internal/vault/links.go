package vault

import (
	"path"
	"sort"
	"strings"
)

// ResolveLinkTarget resolves an Obsidian wikilink/embed target against allFiles (relative POSIX paths
// of vault notes and viewable assets) using Obsidian shortest-path + relative + ancestor-subvault rules.
// Returns matching candidate paths sorted by best match first.
func ResolveLinkTarget(rawTarget, fromPath string, allFiles []string) []string {
	target := strings.TrimSpace(rawTarget)
	if idx := strings.IndexByte(target, '|'); idx >= 0 {
		target = strings.TrimSpace(target[:idx])
	}
	if idx := strings.IndexByte(target, '#'); idx >= 0 {
		target = strings.TrimSpace(target[:idx])
	}
	target = strings.ReplaceAll(target, "\\", "/")
	target = strings.TrimPrefix(target, "/")
	if target == "" {
		return nil
	}

	fromDir := ""
	if fromPath != "" {
		d := path.Dir(fromPath)
		if d != "." {
			fromDir = d
		}
	}

	// Explicit relative path (./ or ../).
	if strings.HasPrefix(target, "./") || strings.HasPrefix(target, "../") {
		joined := path.Clean(path.Join(fromDir, target))
		if joined == "." || joined == ".." || strings.HasPrefix(joined, "../") {
			return nil
		}
		return matchExactCandidates(joined, allFiles)
	}

	lowerTarget := strings.ToLower(target)
	tryMD := !strings.HasSuffix(lowerTarget, ".md")
	lowerTargetMD := lowerTarget + ".md"
	hasSlash := strings.Contains(target, "/")

	// Build ancestor directories of fromDir (closest first), excluding empty root.
	var ancestors []string
	for cur := fromDir; cur != ""; {
		ancestors = append(ancestors, cur)
		parent := path.Dir(cur)
		if parent == "." || parent == cur {
			break
		}
		cur = parent
	}

	type scored struct {
		path      string
		tier      int
		commonDir int
		depth     int
		caseExact bool
	}

	matches := make([]scored, 0, 4)
	seen := make(map[string]struct{})

	addMatch := func(p string, tier int, caseExact bool) {
		if _, ok := seen[p]; ok {
			return
		}
		seen[p] = struct{}{}
		matches = append(matches, scored{
			path:      p,
			tier:      tier,
			commonDir: commonDirDepth(fromDir, dirOf(p)),
			depth:     strings.Count(p, "/"),
			caseExact: caseExact,
		})
	}

	for _, f := range allFiles {
		lf := strings.ToLower(f)

		if hasSlash {
			// Tier 0: exact path from vault root.
			if lf == lowerTarget || (tryMD && lf == lowerTargetMD) {
				exact := f == target || (tryMD && f == target+".md")
				addMatch(f, 0, exact)
				continue
			}
			// Tier 1..N: relative to fromDir or an ancestor folder (handles nested sub-vaults like Projects/).
			matchedAncestor := false
			for i, anc := range ancestors {
				prefix := strings.ToLower(anc) + "/"
				if lf == prefix+lowerTarget || (tryMD && lf == prefix+lowerTargetMD) {
					exact := f == anc+"/"+target || (tryMD && f == anc+"/"+target+".md")
					addMatch(f, 1+i, exact)
					matchedAncestor = true
					break
				}
			}
			if matchedAncestor {
				continue
			}
			// Tier 100: suffix path match anywhere in vault.
			if strings.HasSuffix(lf, "/"+lowerTarget) || (tryMD && strings.HasSuffix(lf, "/"+lowerTargetMD)) {
				exact := strings.HasSuffix(f, "/"+target) || (tryMD && strings.HasSuffix(f, "/"+target+".md"))
				addMatch(f, 100, exact)
			}
			continue
		}

		// Target without '/': match basename (with or without .md).
		base := path.Base(f)
		lbase := strings.ToLower(base)
		if lbase == lowerTarget || (tryMD && lbase == lowerTargetMD) {
			exact := base == target || (tryMD && base == target+".md")
			fDir := dirOf(f)
			tier := 10
			if fDir == fromDir {
				tier = 0 // same folder as current note
			} else if fDir == "" {
				tier = 1 // vault root
			} else if isAncestorDir(fDir, fromDir) {
				tier = 2
			}
			addMatch(f, tier, exact)
		}
	}

	sort.Slice(matches, func(i, j int) bool {
		a, b := matches[i], matches[j]
		if a.tier != b.tier {
			return a.tier < b.tier
		}
		if a.commonDir != b.commonDir {
			return a.commonDir > b.commonDir
		}
		if a.depth != b.depth {
			return a.depth < b.depth
		}
		if a.caseExact != b.caseExact {
			return a.caseExact
		}
		return strings.ToLower(a.path) < strings.ToLower(b.path)
	})

	out := make([]string, len(matches))
	for i, m := range matches {
		out[i] = m.path
	}
	return out
}

func matchExactCandidates(joined string, allFiles []string) []string {
	lower := strings.ToLower(joined)
	tryMD := !strings.HasSuffix(lower, ".md")
	lowerMD := lower + ".md"

	var exact, ci []string
	for _, f := range allFiles {
		if f == joined || (tryMD && f == joined+".md") {
			exact = append(exact, f)
		} else {
			lf := strings.ToLower(f)
			if lf == lower || (tryMD && lf == lowerMD) {
				ci = append(ci, f)
			}
		}
	}
	sort.Strings(exact)
	sort.Strings(ci)
	return append(exact, ci...)
}

func dirOf(p string) string {
	d := path.Dir(p)
	if d == "." {
		return ""
	}
	return d
}

func isAncestorDir(candidate, dir string) bool {
	if candidate == "" || dir == "" {
		return false
	}
	return strings.HasPrefix(dir, candidate+"/")
}

func commonDirDepth(a, b string) int {
	if a == "" || b == "" {
		return 0
	}
	pa := strings.Split(a, "/")
	pb := strings.Split(b, "/")
	n := len(pa)
	if len(pb) < n {
		n = len(pb)
	}
	depth := 0
	for i := 0; i < n; i++ {
		if strings.EqualFold(pa[i], pb[i]) {
			depth++
		} else {
			break
		}
	}
	return depth
}
