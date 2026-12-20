package vlr

import (
	"context"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/rudyorre/scratch2/snippets/vfl-americas/internal/scoring"
)

// ScrapedMatch holds structured stats extracted from a VLR.gg match page.
type ScrapedMatch struct {
	VLRMatchID  string                     `json:"vlrMatchId"`
	VLRURL      string                     `json:"vlrUrl"`
	Team1Name   string                     `json:"team1Name"`
	Team2Name   string                     `json:"team2Name"`
	Team1Tag    string                     `json:"team1Tag"`
	Team2Tag    string                     `json:"team2Tag"`
	Team1Score  int                        `json:"team1Score"`
	Team2Score  int                        `json:"team2Score"`
	Maps        []scoring.MapScore         `json:"maps"`
	PlayerStats []scoring.PlayerMatchInput `json:"playerStats"`
}

var (
	reVLRMatchPath = regexp.MustCompile(`^/(\d+)(?:/[^/?#]*)?/?$`)
	reGameSection  = regexp.MustCompile(`<div class="vm-stats-game[^"]*"\s+data-game-id="([^"]+)"`)
	rePlayerLink   = regexp.MustCompile(`href="/player/(\d+)/[^"]*"`)
	rePlayerName   = regexp.MustCompile(`ovw-player-name[^>]*>([^<]+)<`)
	rePlayerTag    = regexp.MustCompile(`ovw-player-tag[^>]*>([^<]+)<`)
	reRating       = regexp.MustCompile(`(?s)data-col="rating2".*?mod-both">([^<]+)<`)
	reACS          = regexp.MustCompile(`(?s)data-col="acs".*?mod-both">(\d+)<`)
	reKills        = regexp.MustCompile(`(?s)data-col="kills".*?mod-both">(\d+)<`)
	reMapScore     = regexp.MustCompile(`<div class="score[^"]*"[^>]*>\s*(\d+)\s*</div>`)
	reMapName      = regexp.MustCompile(`(?s)<div class="map-name">.*?<span[^>]*>\s*([A-Za-z]+)`)
	reTeamName     = regexp.MustCompile(`<div class="team-name">\s*([^<]+?)\s*</div>`)
	reTr           = regexp.MustCompile(`(?s)<tr>(.*?)</tr>`)
	reTd           = regexp.MustCompile(`(?s)<td[^>]*>(.*?)</td>`)
	rePopable      = regexp.MustCompile(`(?s)<div class="wf-popable-contents.*?</div>\s*</div>\s*</div>\s*</div>`)
	rePerfName     = regexp.MustCompile(`(?s)<div>\s*([^\s<][^<]*?)\s*<div class="team-tag`)
	reTags         = regexp.MustCompile(`<[^>]+>`)
)

// NormalizeMatchURL validates that rawURL is strictly an https://(www.)vlr.gg/<id>/... URL
// to prevent SSRF and returns the canonical URL and numeric match ID.
func NormalizeMatchURL(rawURL string) (canonURL string, matchID string, err error) {
	rawURL = strings.TrimSpace(rawURL)
	u, err := url.Parse(rawURL)
	if err != nil {
		return "", "", fmt.Errorf("invalid URL: %w", err)
	}
	if u.Scheme != "https" {
		return "", "", fmt.Errorf("only https://www.vlr.gg URLs are allowed")
	}
	host := strings.ToLower(u.Hostname())
	if host != "vlr.gg" && host != "www.vlr.gg" {
		return "", "", fmt.Errorf("host %q is not vlr.gg", host)
	}
	m := reVLRMatchPath.FindStringSubmatch(u.Path)
	if m == nil {
		return "", "", fmt.Errorf("path %q is not a VLR.gg match URL (expected /<match-id>/...)", u.Path)
	}
	cleanPath := strings.TrimRight(u.Path, "/")
	return "https://www.vlr.gg" + cleanPath, m[1], nil
}

// FetchMatch scrapes overview + performance tabs from a validated VLR.gg match URL.
func FetchMatch(ctx context.Context, client *http.Client, rawURL string) (*ScrapedMatch, error) {
	canonURL, matchID, err := NormalizeMatchURL(rawURL)
	if err != nil {
		return nil, err
	}
	if client == nil {
		client = &http.Client{Timeout: 15 * time.Second}
	}
	ovHTML, err := fetchHTML(ctx, client, canonURL)
	if err != nil {
		return nil, fmt.Errorf("fetch overview: %w", err)
	}
	perfHTML, err := fetchHTML(ctx, client, canonURL+"/?tab=performance")
	if err != nil {
		return nil, fmt.Errorf("fetch performance: %w", err)
	}
	return ParseMatchHTML(matchID, canonURL, ovHTML, perfHTML)
}

func fetchHTML(ctx context.Context, client *http.Client, targetURL string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/125.0 Safari/537.36")
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("vlr.gg returned HTTP %d", resp.StatusCode)
	}
	// Limit response size to 4 MiB.
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return "", err
	}
	return string(body), nil
}

type ovwRow struct {
	pid    string
	name   string
	tag    string
	rating float64
	acs    int
	kills  int
}

// ParseMatchHTML parses VLR.gg overview and performance HTML into a ScrapedMatch.
func ParseMatchHTML(matchID, canonURL, ovHTML, perfHTML string) (*ScrapedMatch, error) {
	idx := strings.Index(ovHTML, `class="vm-stats-container"`)
	if idx < 0 {
		return nil, fmt.Errorf("missing vm-stats-container in VLR overview HTML")
	}
	cont := ovHTML[idx:]
	locs := reGameSection.FindAllStringSubmatchIndex(cont, -1)
	if len(locs) == 0 {
		return nil, fmt.Errorf("no vm-stats-game sections found")
	}

	allStats := map[string]ovwRow{}
	type rawMap struct {
		name      string
		team1Name string
		team2Name string
		s1, s2    int
		team1     []ovwRow
		team2     []ovwRow
	}
	var rawMaps []rawMap

	for i, loc := range locs {
		gid := cont[loc[2]:loc[3]]
		bodyStart := loc[1]
		bodyEnd := len(cont)
		if i+1 < len(locs) {
			bodyEnd = locs[i+1][0]
		}
		body := cont[bodyStart:bodyEnd]
		rows := parseOvwRows(body)
		if gid == "all" {
			for _, r := range rows {
				allStats[r.pid] = r
			}
			continue
		}
		scoreMatches := reMapScore.FindAllStringSubmatch(body, 2)
		if len(scoreMatches) < 2 || len(rows) < 10 {
			continue
		}
		s1, _ := strconv.Atoi(scoreMatches[0][1])
		s2, _ := strconv.Atoi(scoreMatches[1][1])
		mname := fmt.Sprintf("Map %d", len(rawMaps)+1)
		if mm := reMapName.FindStringSubmatch(body); mm != nil {
			mname = strings.TrimSpace(mm[1])
		}
		tNames := reTeamName.FindAllStringSubmatch(body, 2)
		t1n, t2n := "", ""
		if len(tNames) > 0 {
			t1n = strings.TrimSpace(html.UnescapeString(tNames[0][1]))
		}
		if len(tNames) > 1 {
			t2n = strings.TrimSpace(html.UnescapeString(tNames[1][1]))
		}
		rawMaps = append(rawMaps, rawMap{
			name:      mname,
			team1Name: t1n,
			team2Name: t2n,
			s1:        s1,
			s2:        s2,
			team1:     rows[:5],
			team2:     rows[5:10],
		})
	}

	if len(rawMaps) == 0 {
		return nil, fmt.Errorf("no completed maps found on VLR.gg match page")
	}

	mk := parsePerfMultikills(perfHTML)

	res := &ScrapedMatch{
		VLRMatchID: matchID,
		VLRURL:     canonURL,
		Team1Name:  rawMaps[0].team1Name,
		Team2Name:  rawMaps[0].team2Name,
		Team1Tag:   rawMaps[0].team1[0].tag,
		Team2Tag:   rawMaps[0].team2[0].tag,
	}

	perPlayer := map[string]*scoring.PlayerMatchInput{}
	order := []string{}
	for _, rm := range rawMaps {
		if rm.s1 > rm.s2 {
			res.Team1Score++
		} else if rm.s2 > rm.s1 {
			res.Team2Score++
		}
		res.Maps = append(res.Maps, scoring.MapScore{
			Name:       rm.name,
			Team1Score: rm.s1,
			Team2Score: rm.s2,
		})
		for sideIdx, plist := range [][]ovwRow{rm.team1, rm.team2} {
			teamSlot := "team1"
			if sideIdx == 1 {
				teamSlot = "team2"
			}
			for _, pl := range plist {
				ent, ok := perPlayer[pl.pid]
				if !ok {
					all := allStats[pl.pid]
					rating := all.rating
					if rating == 0 {
						rating = pl.rating
					}
					acs := all.acs
					if acs == 0 {
						acs = pl.acs
					}
					mvals := mk[strings.ToLower(pl.name)]
					ent = &scoring.PlayerMatchInput{
						PlayerID:   pl.pid,
						PlayerName: pl.name,
						TeamID:     teamSlot,
						Rating:     rating,
						ACS:        acs,
						K4:         mvals[0],
						K5:         mvals[1],
					}
					perPlayer[pl.pid] = ent
					order = append(order, pl.pid)
				}
				ent.MapKills = append(ent.MapKills, pl.kills)
			}
		}
	}

	for _, pid := range order {
		res.PlayerStats = append(res.PlayerStats, *perPlayer[pid])
	}
	return res, nil
}

func parseOvwRows(body string) []ovwRow {
	parts := strings.Split(body, `<div class="ovw-row">`)
	if len(parts) <= 1 {
		return nil
	}
	var out []ovwRow
	for _, r := range parts[1:] {
		pm := rePlayerLink.FindStringSubmatch(r)
		if pm == nil {
			continue
		}
		row := ovwRow{pid: pm[1]}
		if m := rePlayerName.FindStringSubmatch(r); m != nil {
			row.name = strings.TrimSpace(html.UnescapeString(m[1]))
		}
		if m := rePlayerTag.FindStringSubmatch(r); m != nil {
			row.tag = strings.TrimSpace(html.UnescapeString(m[1]))
		}
		if m := reRating.FindStringSubmatch(r); m != nil {
			row.rating, _ = strconv.ParseFloat(strings.TrimSpace(m[1]), 64)
		}
		if m := reACS.FindStringSubmatch(r); m != nil {
			row.acs, _ = strconv.Atoi(strings.TrimSpace(m[1]))
		}
		if m := reKills.FindStringSubmatch(r); m != nil {
			row.kills, _ = strconv.Atoi(strings.TrimSpace(m[1]))
		}
		out = append(out, row)
	}
	return out
}

func parsePerfMultikills(perfHTML string) map[string][2]int {
	out := map[string][2]int{}
	idx := strings.Index(perfHTML, `class="vm-stats-container"`)
	if idx < 0 {
		return out
	}
	cont := perfHTML[idx:]
	locs := reGameSection.FindAllStringSubmatchIndex(cont, -1)
	for i, loc := range locs {
		if cont[loc[2]:loc[3]] != "all" {
			continue
		}
		bodyStart := loc[1]
		bodyEnd := len(cont)
		if i+1 < len(locs) {
			bodyEnd = locs[i+1][0]
		}
		body := cont[bodyStart:bodyEnd]
		ti := strings.Index(body, "mod-adv-stats")
		if ti < 0 {
			continue
		}
		tbl := body[ti:]
		if end := strings.Index(tbl, "</table>"); end >= 0 {
			tbl = tbl[:end]
		}
		trs := reTr.FindAllStringSubmatch(tbl, -1)
		for j, tr := range trs {
			if j == 0 {
				continue // header row
			}
			// Strip popup victim lists before reading cells so victim names never leak!
			clean := rePopable.ReplaceAllString(tr[1], "")
			nm := rePerfName.FindStringSubmatch(clean)
			if nm == nil {
				continue
			}
			name := strings.ToLower(strings.TrimSpace(html.UnescapeString(nm[1])))
			tds := reTd.FindAllStringSubmatch(clean, -1)
			if len(tds) >= 6 {
				k4 := parseCellInt(tds[4][1])
				k5 := parseCellInt(tds[5][1])
				out[name] = [2]int{k4, k5}
			}
		}
	}
	return out
}

func parseCellInt(s string) int {
	plain := strings.TrimSpace(reTags.ReplaceAllString(s, ""))
	v, _ := strconv.Atoi(plain)
	return v
}
