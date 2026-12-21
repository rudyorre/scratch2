package vlr

import (
	"context"
	"fmt"
	"html"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/rudyorre/scratch2/snippets/vfl-americas/internal/scoring"
)

// EventTeam is a participating team scraped from a VLR.gg event page.
type EventTeam struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	ShortName string `json:"shortName"`
	Path      string `json:"-"`
}

// EventPlayer is an active rostered player scraped from VLR.gg team + stats pages.
type EventPlayer struct {
	ID           string   `json:"id"`
	Name         string   `json:"name"`
	TeamID       string   `json:"teamId"`
	Role         string   `json:"role"`
	Price        float64  `json:"price"`
	RecentRating float64  `json:"recentRating"`
	RecentACS    float64  `json:"recentAcs"`
	RecentKPR    float64  `json:"recentKpr"`
	TopAgents    []string `json:"topAgents"`
}

// EventMatch is a scheduled or completed match scraped from VLR.gg's /event/matches page.
type EventMatch struct {
	ID          string `json:"id"`
	VLRURL      string `json:"vlrUrl"`
	Gameweek    int    `json:"gameweek"`
	ScheduledAt int64  `json:"scheduledAt"`
	SeriesLabel string `json:"seriesLabel"`
	Team1ID     string `json:"team1Id"`
	Team2ID     string `json:"team2Id"`
	Team1Name   string `json:"team1Name"`
	Team2Name   string `json:"team2Name"`
	Team1Score  int    `json:"team1Score"`
	Team2Score  int    `json:"team2Score"`
	IsComplete  bool   `json:"isComplete"`
}

// EventSnapshot is a complete live scrape of a VLR.gg event (teams, rosters, recent form, schedule).
type EventSnapshot struct {
	EventID   string        `json:"vlrEventId"`
	EventName string        `json:"eventName"`
	Teams     []EventTeam   `json:"teams"`
	Players   []EventPlayer `json:"players"`
	Matches   []EventMatch  `json:"matches"`
}

// agentToRole maps canonical VLR agent image slugs to VFL roles.
var agentToRole = map[string]string{
	// Duelists
	"jett": scoring.RoleDuelist, "raze": scoring.RoleDuelist, "neon": scoring.RoleDuelist,
	"reyna": scoring.RoleDuelist, "phoenix": scoring.RoleDuelist, "yoru": scoring.RoleDuelist,
	"iso": scoring.RoleDuelist, "waylay": scoring.RoleDuelist, "hush": scoring.RoleDuelist,
	// Initiators
	"sova": scoring.RoleInitiator, "breach": scoring.RoleInitiator, "skye": scoring.RoleInitiator,
	"kayo": scoring.RoleInitiator, "fade": scoring.RoleInitiator, "gekko": scoring.RoleInitiator,
	"tejo": scoring.RoleInitiator,
	// Controllers
	"omen": scoring.RoleController, "viper": scoring.RoleController, "brimstone": scoring.RoleController,
	"astra": scoring.RoleController, "harbor": scoring.RoleController, "clove": scoring.RoleController,
	// Sentinels
	"killjoy": scoring.RoleSentinel, "cypher": scoring.RoleSentinel, "sage": scoring.RoleSentinel,
	"chamber": scoring.RoleSentinel, "deadlock": scoring.RoleSentinel, "vyse": scoring.RoleSentinel,
	"veto": scoring.RoleSentinel,
}

var (
	reEventID      = regexp.MustCompile(`^\d+$`)
	reEventTitle   = regexp.MustCompile(`(?s)<h1[^>]*>(.*?)</h1>`)
	reEventTeam    = regexp.MustCompile(`class="wf-module-item event-team-name"\s+href="(/team/(\d+)/[^"]+)"[^>]*>\s*([^<]+?)\s*</a>`)
	reTeamTag      = regexp.MustCompile(`class="wf-title team-header-tag"[^>]*>\s*([^<]+?)\s*<`)
	reRosterRole   = regexp.MustCompile(`(?s)team-roster-item-name-role[^>]*>(.*?)</div>`)
	reRosterAlias  = regexp.MustCompile(`(?s)team-roster-item-name-alias[^>]*>(.*?)</div>`)
	reStatsAgent   = regexp.MustCompile(`/img/vlr/game/agents/([a-z0-9_-]+)\.png[^>]*>\s*(?:<span class="st-agent-n">(\d+)%</span>)?`)
	reMatchAnchor  = regexp.MustCompile(`(?s)<a href="(/(\d+)/[^"]+)" class="wf-module-item match-item[^"]*">(.*?)</a>`)
	reMatchTime    = regexp.MustCompile(`match-item-time[^>]*>\s*([^<]+?)\s*<`)
	reMatchTeam    = regexp.MustCompile(`(?s)<div class="match-item-vs-team-name">(.*?)</div>\s*</div>`)
	reMatchSeries  = regexp.MustCompile(`match-item-event-series[^>]*>\s*([^<]+?)\s*<`)
	reMatchScoreEl = regexp.MustCompile(`match-item-vs-team-score[^>]*>\s*([^<]+?)\s*<`)
	reDateText     = regexp.MustCompile(`([A-Za-z]+ \d+, \d{4})`)
)

// recentAmericasStatEvents prioritizes official VCT + Kickoff Qualifier events over showmatches.
var recentAmericasStatEvents = []string{
	"2766", // VALORANT Champions 2026
	"2977", // VCT 2026 Americas Stage 2
	"3180", // VCT 2027 Americas Kickoff LCQ
	"3179", // VCT 2027 Americas Kickoff NA Qualifier
	"3183", // VCT 2027 Americas Kickoff Brazil Qualifier
	"3188", // VCT 2027 Americas Kickoff LATAM Final
	"2860", // VCT 2026 Americas Stage 1
	"3265", // SEN City Classic 2026 (fallback for rookies)
}

// Partner Americas teams get a modest VFL pricing tier bump (+0.6 VP) reflecting team strength.
var partnerAmericasTeams = map[string]bool{
	"120": true, "11058": true, "2355": true, "2359": true,
	"6961": true, "7386": true, "1034": true, "2": true,
}

func politeFetch(ctx context.Context, client *http.Client, targetURL string) (string, error) {
	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case <-time.After(180 * time.Millisecond):
	}
	body, err := fetchHTML(ctx, client, targetURL)
	if err != nil && strings.Contains(err.Error(), "HTTP 429") {
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-time.After(2 * time.Second):
		}
		return fetchHTML(ctx, client, targetURL)
	}
	return body, err
}

// FetchEventSnapshot scrapes teams, active rosters, recent VLR form/roles, and schedule from VLR.gg.
func FetchEventSnapshot(ctx context.Context, client *http.Client, eventID string) (*EventSnapshot, error) {
	eventID = strings.TrimSpace(eventID)
	if !reEventID.MatchString(eventID) {
		return nil, fmt.Errorf("invalid VLR event ID %q (expected digits)", eventID)
	}
	if client == nil {
		client = &http.Client{Timeout: 20 * time.Second}
	}

	evHTML, err := fetchHTML(ctx, client, fmt.Sprintf("https://www.vlr.gg/event/%s", eventID))
	if err != nil {
		return nil, fmt.Errorf("fetch event %s: %w", eventID, err)
	}

	evName := "VCT Americas Event " + eventID
	if tm := reEventTitle.FindStringSubmatch(evHTML); tm != nil {
		evName = strings.TrimSpace(html.UnescapeString(reTags.ReplaceAllString(tm[1], "")))
	}

	teamMatches := reEventTeam.FindAllStringSubmatch(evHTML, -1)
	if len(teamMatches) == 0 {
		return nil, fmt.Errorf("no teams found on VLR event %s", eventID)
	}

	var teams []EventTeam
	type rawPlayer struct {
		id     string
		name   string
		teamID string
	}
	var rawPlayers []rawPlayer

	for _, tm := range teamMatches {
		tPath, tid, tName := tm[1], tm[2], strings.TrimSpace(html.UnescapeString(tm[3]))
		th, err := politeFetch(ctx, client, "https://www.vlr.gg"+tPath)
		if err != nil {
			return nil, fmt.Errorf("fetch team %s: %w", tid, err)
		}
		tag := strings.ToUpper(tName)
		if len(tag) > 4 {
			tag = tag[:4]
		}
		if tagM := reTeamTag.FindStringSubmatch(th); tagM != nil {
			tag = strings.TrimSpace(html.UnescapeString(tagM[1]))
		}
		teams = append(teams, EventTeam{ID: tid, Name: tName, ShortName: tag, Path: tPath})

		// Extract active players only (between "players" and "staff", excluding inactive/sub).
		sec := th
		if idxP := strings.Index(th, "players"); idxP >= 0 {
			if idxS := strings.Index(th[idxP+50:], "staff"); idxS > 0 {
				sec = th[idxP : idxP+50+idxS]
			}
		}
		for _, blk := range strings.Split(sec, `<div class="team-roster-item">`)[1:] {
			pm := rePlayerLink.FindStringSubmatch(blk)
			if pm == nil {
				continue
			}
			if rm := reRosterRole.FindStringSubmatch(blk); rm != nil {
				rtxt := strings.ToLower(strings.TrimSpace(reTags.ReplaceAllString(rm[1], "")))
				if rtxt == "inactive" || rtxt == "sub" {
					continue
				}
			}
			alias := pm[1]
			if am := reRosterAlias.FindStringSubmatch(blk); am != nil {
				alias = strings.TrimSpace(html.UnescapeString(reTags.ReplaceAllString(am[1], "")))
			}
			rawPlayers = append(rawPlayers, rawPlayer{id: pm[1], name: alias, teamID: tid})
		}
	}

	// Bulk-fetch player recent form & agents from this event's stats + recent Americas events.
	type bulkStat struct {
		rating float64
		acs    float64
		kpr    float64
		agents []agentPct
	}
	statsByPID := map[string]bulkStat{}

	statEventIDs := append([]string{eventID}, recentAmericasStatEvents...)
	for _, sid := range statEventIDs {
		sh, err := politeFetch(ctx, client, fmt.Sprintf("https://www.vlr.gg/event/stats/%s", sid))
		if err != nil {
			continue
		}
		tbIdx := strings.Index(sh, "<tbody>")
		if tbIdx < 0 {
			continue
		}
		tb := sh[tbIdx:]
		if end := strings.Index(tb, "</tbody>"); end >= 0 {
			tb = tb[:end]
		}
		for _, tr := range reTr.FindAllStringSubmatch(tb, -1) {
			pm := rePlayerLink.FindStringSubmatch(tr[1])
			if pm == nil {
				continue
			}
			pid := pm[1]
			if _, exists := statsByPID[pid]; exists {
				continue
			}
			rat, _ := strconv.ParseFloat(extractDataCol(tr[1], "rating"), 64)
			acs, _ := strconv.ParseFloat(extractDataCol(tr[1], "acs"), 64)
			kpr, _ := strconv.ParseFloat(extractDataCol(tr[1], "kpr"), 64)
			var ags []agentPct
			for _, am := range reStatsAgent.FindAllStringSubmatch(tr[1], -1) {
				pct := 25
				if am[2] != "" {
					pct, _ = strconv.Atoi(am[2])
				}
				ags = append(ags, agentPct{agent: strings.ToLower(am[1]), pct: pct})
			}
			statsByPID[pid] = bulkStat{rating: rat, acs: acs, kpr: kpr, agents: ags}
		}
	}

	players := make([]EventPlayer, 0, len(rawPlayers))
	for _, rp := range rawPlayers {
		st, ok := statsByPID[rp.id]
		if !ok {
			st = bulkStat{rating: 1.00, acs: 195, kpr: 0.68}
		}
		role, topAgents := InferRoleAndAgents(st.agents)
		price := EstimateVPPrice(st.rating, st.kpr, role, partnerAmericasTeams[rp.teamID])
		players = append(players, EventPlayer{
			ID:           rp.id,
			Name:         rp.name,
			TeamID:       rp.teamID,
			Role:         role,
			Price:        price,
			RecentRating: math.Round(st.rating*100) / 100,
			RecentACS:    math.Round(st.acs*10) / 10,
			RecentKPR:    math.Round(st.kpr*100) / 100,
			TopAgents:    topAgents,
		})
	}

	// Scrape event match schedule & completion status.
	msHTML, err := politeFetch(ctx, client, fmt.Sprintf("https://www.vlr.gg/event/matches/%s/?series_id=all", eventID))
	if err != nil {
		return nil, fmt.Errorf("fetch event matches %s: %w", eventID, err)
	}
	matches := ParseEventMatchesHTML(msHTML, teams)

	return &EventSnapshot{
		EventID:   eventID,
		EventName: evName,
		Teams:     teams,
		Players:   players,
		Matches:   matches,
	}, nil
}

type agentPct struct {
	agent string
	pct   int
}

func InferRoleAndAgents(ags []agentPct) (role string, topAgents []string) {
	weights := map[string]int{
		scoring.RoleDuelist:    0,
		scoring.RoleInitiator:  0,
		scoring.RoleController: 0,
		scoring.RoleSentinel:   0,
	}
	for _, a := range ags {
		if r, ok := agentToRole[a.agent]; ok {
			weights[r] += a.pct
		}
		if len(topAgents) < 3 {
			topAgents = append(topAgents, a.agent)
		}
	}
	bestRole := scoring.RoleInitiator
	bestW := 0
	for _, r := range []string{scoring.RoleDuelist, scoring.RoleInitiator, scoring.RoleController, scoring.RoleSentinel} {
		if weights[r] > bestW {
			bestW = weights[r]
			bestRole = r
		}
	}
	return bestRole, topAgents
}

// EstimateVPPrice produces VFL-style 0.5 VP increments in [5.5, 12.0] tuned for the 50 VP 6-player cap.
func EstimateVPPrice(rating, kpr float64, role string, isPartner bool) float64 {
	if rating <= 0 {
		rating = 1.00
	}
	if kpr <= 0 {
		kpr = 0.68
	}
	raw := 6.5 + (rating-0.95)*6.5 + (kpr-0.65)*7.0
	if isPartner {
		raw += 0.6
	}
	if role == scoring.RoleDuelist {
		raw += 0.3
	}
	rounded := math.Round(raw*2) / 2
	if rounded < 5.5 {
		return 5.5
	}
	if rounded > 12.0 {
		return 12.0
	}
	return rounded
}

func extractDataCol(trHTML, col string) string {
	marker := `data-col="` + col + `"`
	idx := strings.Index(trHTML, marker)
	if idx < 0 {
		return ""
	}
	rest := trHTML[idx+len(marker):]
	gt := strings.Index(rest, ">")
	if gt < 0 {
		return ""
	}
	rest = rest[gt+1:]
	end := strings.Index(rest, "</td>")
	if end < 0 {
		return ""
	}
	return strings.TrimSpace(reTags.ReplaceAllString(rest[:end], ""))
}

// ParseEventMatchesHTML parses VLR.gg's /event/matches/<id> page into weekly Gameweek fixtures.
func ParseEventMatchesHTML(msHTML string, teams []EventTeam) []EventMatch {
	teamByName := map[string]string{}
	for _, t := range teams {
		teamByName[strings.ToLower(t.Name)] = t.ID
		teamByName[strings.ToLower(t.ShortName)] = t.ID
	}

	blocks := strings.Split(msHTML, `<div class="wf-label mod-large">`)
	if len(blocks) <= 1 {
		return nil
	}

	var firstDay time.Time
	var out []EventMatch
	for _, blk := range blocks[1:] {
		endLabel := strings.Index(blk, "</div>")
		if endLabel < 0 {
			continue
		}
		labelText := strings.TrimSpace(reTags.ReplaceAllString(blk[:endLabel], ""))
		day := time.Now().UTC().Truncate(24 * time.Hour)
		if dm := reDateText.FindStringSubmatch(labelText); dm != nil {
			if parsed, err := time.Parse("January 2, 2006", dm[1]); err == nil {
				day = parsed.UTC()
			}
		}
		if firstDay.IsZero() {
			firstDay = day
		}
		gw := int(day.Sub(firstDay).Hours()/24)/7 + 1
		if gw < 1 {
			gw = 1
		}

		for _, mm := range reMatchAnchor.FindAllStringSubmatch(blk, -1) {
			path, mid, body := mm[1], mm[2], mm[3]
			sched := day
			if tm := reMatchTime.FindStringSubmatch(body); tm != nil {
				if pt, err := time.Parse("2006-01-02 3:04 PM", day.Format("2006-01-02")+" "+strings.TrimSpace(tm[1])); err == nil {
					sched = pt.UTC()
				}
			}

			teamDivs := reMatchTeam.FindAllStringSubmatch(body, 2)
			t1Name, t2Name := "TBD", "TBD"
			if len(teamDivs) > 0 {
				t1Name = strings.TrimSpace(html.UnescapeString(reTags.ReplaceAllString(teamDivs[0][1], "")))
			}
			if len(teamDivs) > 1 {
				t2Name = strings.TrimSpace(html.UnescapeString(reTags.ReplaceAllString(teamDivs[1][1], "")))
			}
			t1ID := teamByName[strings.ToLower(t1Name)]
			t2ID := teamByName[strings.ToLower(t2Name)]

			seriesLabel := ""
			if sm := reMatchSeries.FindStringSubmatch(body); sm != nil {
				seriesLabel = strings.TrimSpace(html.UnescapeString(sm[1]))
			}

			scEls := reMatchScoreEl.FindAllStringSubmatch(body, 2)
			s1, s2 := 0, 0
			hasScores := false
			if len(scEls) >= 2 {
				v1, e1 := strconv.Atoi(strings.TrimSpace(scEls[0][1]))
				v2, e2 := strconv.Atoi(strings.TrimSpace(scEls[1][1]))
				if e1 == nil && e2 == nil {
					s1, s2, hasScores = v1, v2, true
				}
			}
			isComp := strings.Contains(body, "Completed") || hasScores

			out = append(out, EventMatch{
				ID:          "vlr-" + mid,
				VLRURL:      "https://www.vlr.gg" + path,
				Gameweek:    gw,
				ScheduledAt: sched.Unix(),
				SeriesLabel: seriesLabel,
				Team1ID:     t1ID,
				Team2ID:     t2ID,
				Team1Name:   t1Name,
				Team2Name:   t2Name,
				Team1Score:  s1,
				Team2Score:  s2,
				IsComplete:  isComp,
			})
		}
	}
	return out
}
