package vault

import (
	"encoding/json"
	"errors"
	"io/fs"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	defaultDailyFormat        = "YYYY-MM-DD"
	defaultTemplateDateFormat = "YYYY-MM-DD"
	defaultTemplateTimeFormat = "HH:mm"
)

// DailyNoteConfig describes the Daily Notes core-plugin configuration for the root vault
// or a nested sub-vault (a subdirectory containing its own .obsidian/ folder).
type DailyNoteConfig struct {
	Vault           string `json:"vault"`
	Label           string `json:"label"`
	Enabled         bool   `json:"enabled"`
	Folder          string `json:"folder"`
	Format          string `json:"format"`
	Template        string `json:"template"`
	HasCustomConfig bool   `json:"hasCustomConfig"`
}

// DailyNoteResult is returned by EnsureDailyNote.
type DailyNoteResult struct {
	Path    string `json:"path"`
	Vault   string `json:"vault"`
	Created bool   `json:"created"`
}

type templatesConfig struct {
	Folder     string
	DateFormat string
	TimeFormat string
}

var templateTokenRe = regexp.MustCompile(`\{\{\s*(title|date|time)(?::([^}]*))?\s*\}\}`)

// DailyNoteConfigs discovers Daily Notes settings for the root vault and any nested sub-vaults
// (directories containing an .obsidian/ folder). Root is always listed first, followed by
// sub-vaults in case-insensitive path order.
func (v *Vault) DailyNoteConfigs() []DailyNoteConfig {
	subvaults := map[string]struct{}{"": {}}

	_ = fs.WalkDir(v.root.FS(), ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil || p == "." {
			return nil
		}
		if !d.IsDir() {
			return nil
		}
		name := d.Name()
		if name == ".obsidian" {
			parent := path.Dir(p)
			if parent == "." {
				parent = ""
			}
			subvaults[parent] = struct{}{}
			return fs.SkipDir
		}
		if IsIgnoredDir(name) {
			return fs.SkipDir
		}
		return nil
	})

	prefixes := make([]string, 0, len(subvaults))
	for prefix := range subvaults {
		prefixes = append(prefixes, prefix)
	}
	sort.Slice(prefixes, func(i, j int) bool {
		if prefixes[i] == "" {
			return true
		}
		if prefixes[j] == "" {
			return false
		}
		return strings.ToLower(prefixes[i]) < strings.ToLower(prefixes[j])
	})

	configs := make([]DailyNoteConfig, 0, len(prefixes))
	for _, prefix := range prefixes {
		configs = append(configs, v.readDailyNoteConfig(prefix))
	}
	return configs
}

func (v *Vault) readDailyNoteConfig(prefix string) DailyNoteConfig {
	label := prefix
	if label == "" {
		label = filepath.Base(v.rootDir)
	}
	cfg := DailyNoteConfig{
		Vault:   prefix,
		Label:   label,
		Enabled: true,
		Format:  defaultDailyFormat,
	}

	obsDir := ".obsidian"
	if prefix != "" {
		obsDir = prefix + "/.obsidian"
	}

	if data, err := v.root.ReadFile(obsDir + "/core-plugins.json"); err == nil {
		if enabled, ok := parseCorePluginEnabled(data, "daily-notes"); ok {
			cfg.Enabled = enabled
		}
	}

	if data, err := v.root.ReadFile(obsDir + "/daily-notes.json"); err == nil {
		var raw struct {
			Folder   string `json:"folder"`
			Format   string `json:"format"`
			Template string `json:"template"`
		}
		if json.Unmarshal(data, &raw) == nil {
			cfg.HasCustomConfig = true
			cfg.Folder = strings.Trim(strings.TrimSpace(raw.Folder), "/")
			if f := strings.TrimSpace(raw.Format); f != "" {
				cfg.Format = f
			}
			cfg.Template = strings.TrimPrefix(strings.TrimSpace(raw.Template), "/")
		}
	}

	return cfg
}

func (v *Vault) readTemplatesConfig(prefix string) templatesConfig {
	cfg := templatesConfig{
		DateFormat: defaultTemplateDateFormat,
		TimeFormat: defaultTemplateTimeFormat,
	}
	obsDir := ".obsidian"
	if prefix != "" {
		obsDir = prefix + "/.obsidian"
	}
	data, err := v.root.ReadFile(obsDir + "/templates.json")
	if err != nil {
		return cfg
	}
	var raw struct {
		Folder     string `json:"folder"`
		DateFormat string `json:"dateFormat"`
		TimeFormat string `json:"timeFormat"`
	}
	if json.Unmarshal(data, &raw) == nil {
		cfg.Folder = strings.Trim(strings.TrimSpace(raw.Folder), "/")
		if f := strings.TrimSpace(raw.DateFormat); f != "" {
			cfg.DateFormat = f
		}
		if f := strings.TrimSpace(raw.TimeFormat); f != "" {
			cfg.TimeFormat = f
		}
	}
	return cfg
}

// parseCorePluginEnabled supports both Obsidian's object format ({"daily-notes": true})
// and legacy array format (["daily-notes", ...]).
func parseCorePluginEnabled(data []byte, pluginID string) (bool, bool) {
	var obj map[string]bool
	if json.Unmarshal(data, &obj) == nil {
		val, exists := obj[pluginID]
		return val, exists
	}
	var arr []string
	if json.Unmarshal(data, &arr) == nil {
		for _, id := range arr {
			if id == pluginID {
				return true, true
			}
		}
		return false, true
	}
	return false, false
}

// ResolveDailyNoteConfig selects the daily note config for either an explicit sub-vault name
// or the deepest sub-vault ancestor of fromPath.
func (v *Vault) ResolveDailyNoteConfig(vaultName, fromPath string, explicitVault bool) (DailyNoteConfig, error) {
	configs := v.DailyNoteConfigs()
	if explicitVault {
		target := strings.Trim(strings.TrimSpace(vaultName), "/")
		for _, cfg := range configs {
			if cfg.Vault == target {
				return cfg, nil
			}
		}
		return DailyNoteConfig{}, ErrNotFound
	}

	cleanFrom := strings.Trim(strings.TrimSpace(fromPath), "/")
	bestIdx := 0 // root fallback
	bestLen := -1
	if cleanFrom != "" {
		for i, cfg := range configs {
			if cfg.Vault == "" {
				continue
			}
			if cleanFrom == cfg.Vault || strings.HasPrefix(cleanFrom, cfg.Vault+"/") {
				if len(cfg.Vault) > bestLen {
					bestLen = len(cfg.Vault)
					bestIdx = i
				}
			}
		}
	}
	return configs[bestIdx], nil
}

// DailyNotePath computes the validated vault-relative .md path for a DailyNoteConfig at time t.
func DailyNotePath(cfg DailyNoteConfig, t time.Time) (string, error) {
	format := strings.TrimSpace(cfg.Format)
	if format == "" {
		format = defaultDailyFormat
	}
	formatted := strings.Trim(FormatMoment(format, t), "/")
	if formatted == "" {
		return "", ErrInvalidPath
	}
	if !IsMarkdownPath(formatted) {
		formatted += ".md"
	}

	var parts []string
	if cfg.Vault != "" {
		parts = append(parts, strings.Trim(cfg.Vault, "/"))
	}
	if cfg.Folder != "" {
		parts = append(parts, strings.Trim(cfg.Folder, "/"))
	}
	parts = append(parts, formatted)

	return ValidateNotePath(strings.Join(parts, "/"))
}

// EnsureDailyNote resolves today's daily note path for the target vault/sub-vault, creating
// any missing parent folders and applying the sub-vault's daily note template if the note does
// not yet exist. Existing notes are never overwritten.
func (v *Vault) EnsureDailyNote(vaultName, fromPath string, explicitVault bool, now time.Time) (DailyNoteResult, error) {
	cfg, err := v.ResolveDailyNoteConfig(vaultName, fromPath, explicitVault)
	if err != nil {
		return DailyNoteResult{}, err
	}

	clean, err := DailyNotePath(cfg, now)
	if err != nil {
		return DailyNoteResult{}, err
	}

	v.mu.Lock()
	defer v.mu.Unlock()

	if info, statErr := v.root.Stat(clean); statErr == nil {
		if info.IsDir() {
			return DailyNoteResult{}, ErrInvalidPath
		}
		return DailyNoteResult{
			Path:    clean,
			Vault:   cfg.Vault,
			Created: false,
		}, nil
	} else if !errors.Is(statErr, fs.ErrNotExist) {
		return DailyNoteResult{}, mapRootErr(statErr)
	}

	content := v.renderDailyTemplateLocked(cfg, clean, now)
	if err := v.atomicWriteLocked(clean, []byte(content), 0o644); err != nil {
		return DailyNoteResult{}, err
	}

	return DailyNoteResult{
		Path:    clean,
		Vault:   cfg.Vault,
		Created: true,
	}, nil
}

// SaveDailyNoteConfig validates and writes folder, format, and template settings to
// <vault>/.obsidian/daily-notes.json, preserving any other existing Obsidian keys (such as autorun).
// Only the root vault ("") or an existing discovered sub-vault may be updated.
func (v *Vault) SaveDailyNoteConfig(vaultName, folder, format, template string) (DailyNoteConfig, error) {
	target := strings.Trim(strings.TrimSpace(vaultName), "/")
	existing, err := v.ResolveDailyNoteConfig(target, "", true)
	if err != nil {
		return DailyNoteConfig{}, err
	}

	cleanFolder := strings.Trim(strings.TrimSpace(folder), "/")
	if cleanFolder != "" {
		if _, err := ValidatePath(cleanFolder); err != nil {
			return DailyNoteConfig{}, ErrInvalidPath
		}
	}

	cleanFormat := strings.TrimSpace(format)
	if cleanFormat == "" {
		cleanFormat = defaultDailyFormat
	}

	cleanTemplate := strings.TrimPrefix(strings.TrimSpace(template), "/")
	if cleanTemplate != "" {
		if _, err := ValidatePath(cleanTemplate); err != nil {
			return DailyNoteConfig{}, ErrInvalidPath
		}
	}

	candidate := existing
	candidate.Folder = cleanFolder
	candidate.Format = cleanFormat
	candidate.Template = cleanTemplate
	sampleTime := time.Date(2026, time.December, 30, 12, 0, 0, 0, time.UTC)
	if _, err := DailyNotePath(candidate, sampleTime); err != nil {
		return DailyNoteConfig{}, ErrInvalidPath
	}

	obsDir := ".obsidian"
	if target != "" {
		obsDir = target + "/.obsidian"
	}
	relPath := obsDir + "/daily-notes.json"

	v.mu.Lock()
	defer v.mu.Unlock()

	payload := map[string]any{}
	if raw, readErr := v.root.ReadFile(relPath); readErr == nil {
		_ = json.Unmarshal(raw, &payload)
	}
	payload["folder"] = cleanFolder
	payload["format"] = cleanFormat
	if cleanTemplate != "" {
		payload["template"] = cleanTemplate
	} else {
		delete(payload, "template")
	}

	encoded, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return DailyNoteConfig{}, err
	}
	encoded = append(encoded, '\n')

	if err := v.atomicWriteLocked(relPath, encoded, 0o644); err != nil {
		return DailyNoteConfig{}, err
	}

	return v.readDailyNoteConfig(target), nil
}

func (v *Vault) renderDailyTemplateLocked(cfg DailyNoteConfig, notePath string, now time.Time) string {
	if cfg.Template == "" {
		return ""
	}
	tmplRel := cfg.Template
	if !IsMarkdownPath(tmplRel) {
		tmplRel += ".md"
	}
	if cfg.Vault != "" {
		tmplRel = cfg.Vault + "/" + tmplRel
	}
	cleanTmpl, err := ValidateNotePath(tmplRel)
	if err != nil {
		return ""
	}
	data, err := v.root.ReadFile(cleanTmpl)
	if err != nil {
		return ""
	}

	tcfg := v.readTemplatesConfig(cfg.Vault)
	title := strings.TrimSuffix(path.Base(notePath), path.Ext(notePath))
	return expandObsidianTemplate(string(data), title, now, tcfg)
}

func expandObsidianTemplate(raw, title string, now time.Time, cfg templatesConfig) string {
	return templateTokenRe.ReplaceAllStringFunc(raw, func(match string) string {
		parts := templateTokenRe.FindStringSubmatch(match)
		if len(parts) < 2 {
			return match
		}
		kind := parts[1]
		customFmt := ""
		if len(parts) >= 3 {
			customFmt = strings.TrimSpace(parts[2])
		}
		switch kind {
		case "title":
			return title
		case "date":
			if customFmt != "" {
				return FormatMoment(customFmt, now)
			}
			return FormatMoment(cfg.DateFormat, now)
		case "time":
			if customFmt != "" {
				return FormatMoment(customFmt, now)
			}
			return FormatMoment(cfg.TimeFormat, now)
		default:
			return match
		}
	})
}

// FormatMoment formats time t using Obsidian/Moment.js tokens (YYYY, YY, MMMM, MMM, MM, M,
// DD, D, dddd, ddd, dd, HH, H, hh, h, mm, m, ss, s, A, a) and bracket-escaped literals ([...]).
func FormatMoment(layout string, t time.Time) string {
	var b strings.Builder
	b.Grow(len(layout) + 16)

	for i := 0; i < len(layout); {
		if layout[i] == '[' {
			if end := strings.IndexByte(layout[i+1:], ']'); end >= 0 {
				b.WriteString(layout[i+1 : i+1+end])
				i += end + 2
				continue
			}
		}

		rest := layout[i:]
		switch {
		case strings.HasPrefix(rest, "YYYY"):
			b.WriteString(t.Format("2006"))
			i += 4
		case strings.HasPrefix(rest, "YY"):
			b.WriteString(t.Format("06"))
			i += 2
		case strings.HasPrefix(rest, "MMMM"):
			b.WriteString(t.Format("January"))
			i += 4
		case strings.HasPrefix(rest, "MMM"):
			b.WriteString(t.Format("Jan"))
			i += 3
		case strings.HasPrefix(rest, "MM"):
			b.WriteString(t.Format("01"))
			i += 2
		case strings.HasPrefix(rest, "M"):
			b.WriteString(t.Format("1"))
			i++
		case strings.HasPrefix(rest, "DD"):
			b.WriteString(t.Format("02"))
			i += 2
		case strings.HasPrefix(rest, "D"):
			b.WriteString(t.Format("2"))
			i++
		case strings.HasPrefix(rest, "dddd"):
			b.WriteString(t.Format("Monday"))
			i += 4
		case strings.HasPrefix(rest, "ddd"):
			b.WriteString(t.Format("Mon"))
			i += 3
		case strings.HasPrefix(rest, "dd"):
			b.WriteString(t.Format("Mon")[:2])
			i += 2
		case strings.HasPrefix(rest, "HH"):
			b.WriteString(t.Format("15"))
			i += 2
		case strings.HasPrefix(rest, "H"):
			b.WriteString(strconv.Itoa(t.Hour()))
			i++
		case strings.HasPrefix(rest, "hh"):
			b.WriteString(t.Format("03"))
			i += 2
		case strings.HasPrefix(rest, "h"):
			b.WriteString(t.Format("3"))
			i++
		case strings.HasPrefix(rest, "mm"):
			b.WriteString(t.Format("04"))
			i += 2
		case strings.HasPrefix(rest, "m"):
			b.WriteString(strconv.Itoa(t.Minute()))
			i++
		case strings.HasPrefix(rest, "ss"):
			b.WriteString(t.Format("05"))
			i += 2
		case strings.HasPrefix(rest, "s"):
			b.WriteString(strconv.Itoa(t.Second()))
			i++
		case strings.HasPrefix(rest, "A"):
			b.WriteString(t.Format("PM"))
			i++
		case strings.HasPrefix(rest, "a"):
			b.WriteString(t.Format("pm"))
			i++
		default:
			b.WriteByte(layout[i])
			i++
		}
	}

	return b.String()
}
