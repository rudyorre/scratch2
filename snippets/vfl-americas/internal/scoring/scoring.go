package scoring

import (
	"fmt"
	"math"
	"sort"
	"strings"
)

// Role constants matching VFL's canonical playerRole enum (0..3).
const (
	RoleDuelist    = "duelist"
	RoleInitiator  = "initiator"
	RoleController = "controller"
	RoleSentinel   = "sentinel"
	SlotWildcard   = "wildcard"
)

// EventRules mirrors VFL's eventSettings for the 6-player format.
type EventRules struct {
	MaxPlayersInTeam     int     `json:"maxPlayersInTeam"`
	MaxBudget            float64 `json:"maxBudget"`
	DuelistCount         int     `json:"duelistCount"`
	InitiatorCount       int     `json:"initiatorCount"`
	ControllerCount      int     `json:"controllerCount"`
	SentinelCount        int     `json:"sentinelCount"`
	WildcardCount        int     `json:"wildcardCount"`
	MaxPlayersPerVctTeam int     `json:"maxPlayersPerVctTeam"`
	IGLPlayers           int     `json:"iglPlayers"`
	TransfersPerGameweek int     `json:"transfersPerGameweek"`
	MaxGamesCountedPerGW int     `json:"maxGamesCountedPerGameweek"`
	MinLeagueManagers    int     `json:"minLeagueManagers"`
}

func DefaultAmericasRules() EventRules {
	return EventRules{
		MaxPlayersInTeam:     6,
		MaxBudget:            50.0,
		DuelistCount:         1,
		InitiatorCount:       1,
		ControllerCount:      1,
		SentinelCount:        1,
		WildcardCount:        2,
		MaxPlayersPerVctTeam: 2,
		IGLPlayers:           1,
		TransfersPerGameweek: 3,
		MaxGamesCountedPerGW: 2,
		MinLeagueManagers:    6,
	}
}

// MapScore represents one map's round score between Team1 and Team2.
type MapScore struct {
	Name       string `json:"name"`
	Team1Score int    `json:"team1Score"`
	Team2Score int    `json:"team2Score"`
}

// PlayerMatchInput holds raw VLR.gg statistics for one player in one series.
type PlayerMatchInput struct {
	PlayerID   string  `json:"playerId"`
	PlayerName string  `json:"playerName"`
	TeamID     string  `json:"teamId"`
	MapKills   []int   `json:"mapKills"`
	Rating     float64 `json:"rating"`
	ACS        int     `json:"acs"`
	K4         int     `json:"k4"`
	K5         int     `json:"k5"`
	K6         int     `json:"k6,omitempty"`
	K7         int     `json:"k7,omitempty"`
}

// MatchInput holds all data needed to compute VFL fantasy points for a match.
type MatchInput struct {
	Team1ID     string             `json:"team1Id"`
	Team2ID     string             `json:"team2Id"`
	Maps        []MapScore         `json:"maps"`
	PlayerStats []PlayerMatchInput `json:"playerStats"`
}

// PointBreakdown is VFL's exact 4-field score breakdown for a player in one match.
type PointBreakdown struct {
	PlayerID    string  `json:"playerId"`
	TeamID      string  `json:"teamId"`
	KillPoints  int     `json:"killPoints"`
	MapPoints   int     `json:"mapPoints"`
	BonusPoints int     `json:"bonusPoints"`
	TotalPoints int     `json:"totalPoints"`
	Rating      float64 `json:"rating"`
	RatingRank  int     `json:"ratingRank"`
}

// KillPointsForMap computes VFL per-map kill points:
// 0 kills => -3, 1-4 => -1, 5-9 => 0, 10+ => floor((kills-5)/5).
func KillPointsForMap(kills int) int {
	switch {
	case kills <= 0:
		return -3
	case kills <= 4:
		return -1
	case kills < 10:
		return 0
	default:
		return (kills - 5) / 5
	}
}

// MultiKillPoints computes VFL round multi-kill bonuses added into killPoints.
func MultiKillPoints(k4, k5, k6, k7 int) int {
	return k4*1 + k5*3 + k6*5 + k7*10
}

// TeamMapPoints computes VFL mapPoints for one side of a series.
// Verified against VFL live Event 10 data (including 13-0/0-13 exclusivity and 2-0 sweep bonus).
func TeamMapPoints(maps []MapScore, isTeam1 bool) int {
	pts := 0
	myWins := 0
	oppWins := 0

	for _, m := range maps {
		myScore, oppScore := m.Team1Score, m.Team2Score
		if !isTeam1 {
			myScore, oppScore = m.Team2Score, m.Team1Score
		}
		diff := myScore - oppScore
		if myScore > oppScore {
			myWins++
			pts += 1 // base map win
			// Margin tiers are mutually exclusive (proved by 100T vs KRU 13-0, 13-10 => 9 pts).
			switch {
			case myScore == 13 && oppScore == 0:
				pts += 5
			case diff >= 10:
				pts += 2
			case diff >= 5:
				pts += 1
			}
		} else if myScore < oppScore {
			oppWins++
			switch {
			case myScore == 0 && oppScore == 13:
				pts -= 5
			case diff <= -10:
				pts -= 1
			}
		}
	}

	// Series sweep / win bonus (applied once per series).
	switch {
	case myWins == 2 && oppWins == 0:
		pts += 2
	case myWins == 3 && oppWins == 0:
		pts += 4
	case myWins == 3 && oppWins == 1:
		pts += 1
	}

	return pts
}

// RatingThresholdBonus returns VFL's mutually exclusive average rating milestone bonus.
// Proved by TH RieNs (1.80 rating, #1 in match => 3 + 2 = 5 bonusPoints).
func RatingThresholdBonus(rating float64) int {
	switch {
	case rating >= 2.00:
		return 3
	case rating >= 1.75:
		return 2
	case rating >= 1.50:
		return 1
	default:
		return 0
	}
}

// ScoreMatch computes exact VFL fantasy points for every player in a match.
func ScoreMatch(in MatchInput) []PointBreakdown {
	if len(in.PlayerStats) == 0 {
		return nil
	}

	team1MapPts := TeamMapPoints(in.Maps, true)
	team2MapPts := TeamMapPoints(in.Maps, false)

	// Rank all players in the match by average VLR rating descending.
	// Tiebreaker proved by NRG skuba vs keiko (both 1.18): higher ACS, then total kills.
	type rankEntry struct {
		idx        int
		rating     float64
		acs        int
		totalKills int
		playerID   string
	}
	ranked := make([]rankEntry, len(in.PlayerStats))
	for i, ps := range in.PlayerStats {
		sumK := 0
		for _, k := range ps.MapKills {
			sumK += k
		}
		ranked[i] = rankEntry{
			idx:        i,
			rating:     ps.Rating,
			acs:        ps.ACS,
			totalKills: sumK,
			playerID:   ps.PlayerID,
		}
	}
	sort.Slice(ranked, func(i, j int) bool {
		if ranked[i].rating != ranked[j].rating {
			return ranked[i].rating > ranked[j].rating
		}
		if ranked[i].acs != ranked[j].acs {
			return ranked[i].acs > ranked[j].acs
		}
		if ranked[i].totalKills != ranked[j].totalKills {
			return ranked[i].totalKills > ranked[j].totalKills
		}
		return ranked[i].playerID < ranked[j].playerID
	})

	rankOf := make([]int, len(in.PlayerStats))
	for pos, r := range ranked {
		rankOf[r.idx] = pos + 1
	}

	out := make([]PointBreakdown, len(in.PlayerStats))
	for i, ps := range in.PlayerStats {
		kp := MultiKillPoints(ps.K4, ps.K5, ps.K6, ps.K7)
		for _, k := range ps.MapKills {
			kp += KillPointsForMap(k)
		}

		mp := team2MapPts
		if ps.TeamID == in.Team1ID {
			mp = team1MapPts
		}

		rank := rankOf[i]
		rankBonus := 0
		switch rank {
		case 1:
			rankBonus = 3
		case 2:
			rankBonus = 2
		case 3:
			rankBonus = 1
		}
		bp := rankBonus + RatingThresholdBonus(ps.Rating)

		out[i] = PointBreakdown{
			PlayerID:    ps.PlayerID,
			TeamID:      ps.TeamID,
			KillPoints:  kp,
			MapPoints:   mp,
			BonusPoints: bp,
			TotalPoints: kp + mp + bp,
			Rating:      ps.Rating,
			RatingRank:  rank,
		}
	}
	return out
}

// CapGameweekScores returns the sum of the top maxGames scores in a gameweek.
// Matches VFL's rule: "Players will only score their highest N scores in each Gameweek."
func CapGameweekScores(matchTotals []int, maxGames int) int {
	if len(matchTotals) == 0 || maxGames <= 0 {
		return 0
	}
	cp := make([]int, len(matchTotals))
	copy(cp, matchTotals)
	sort.Slice(cp, func(i, j int) bool { return cp[i] > cp[j] })
	limit := maxGames
	if limit > len(cp) {
		limit = len(cp)
	}
	sum := 0
	for i := 0; i < limit; i++ {
		sum += cp[i]
	}
	return sum
}

// RosterSlot is one selected player on a manager's 6-player squad.
type RosterSlot struct {
	PlayerID string `json:"playerId"`
	SlotType string `json:"slotType"` // duelist, initiator, controller, sentinel, wildcard
	IsIGL    bool   `json:"isIgl"`
}

// PlayerMeta holds the metadata needed to validate a squad.
type PlayerMeta struct {
	ID     string  `json:"id"`
	Name   string  `json:"name"`
	TeamID string  `json:"teamId"`
	Role   string  `json:"role"`
	Price  float64 `json:"price"`
}

// ValidateRoster enforces all VFL 6-player rules (roles, wildcards, budget, max/team, IGL, transfers).
// If prevBaselineIDs is non-empty and enforceTransfers is true, counts incoming players against rules.TransfersPerGameweek.
func ValidateRoster(rules EventRules, slots []RosterSlot, catalog map[string]PlayerMeta, prevBaselineIDs map[string]bool, enforceTransfers bool) (transfersUsed int, totalCost float64, errs []string) {
	if len(slots) != rules.MaxPlayersInTeam {
		errs = append(errs, fmt.Sprintf("Squad must have exactly %d players (got %d).", rules.MaxPlayersInTeam, len(slots)))
	}

	seenPlayers := make(map[string]bool, len(slots))
	teamCounts := make(map[string]int)
	slotCounts := map[string]int{
		RoleDuelist:    0,
		RoleInitiator:  0,
		RoleController: 0,
		RoleSentinel:   0,
		SlotWildcard:   0,
	}
	iglCount := 0

	for _, s := range slots {
		meta, ok := catalog[s.PlayerID]
		if !ok {
			errs = append(errs, fmt.Sprintf("Unknown Americas player ID %q.", s.PlayerID))
			continue
		}
		if seenPlayers[s.PlayerID] {
			errs = append(errs, fmt.Sprintf("Duplicate player %s in squad.", meta.Name))
			continue
		}
		seenPlayers[s.PlayerID] = true

		slotType := strings.ToLower(strings.TrimSpace(s.SlotType))
		if _, validSlot := slotCounts[slotType]; !validSlot {
			errs = append(errs, fmt.Sprintf("Invalid slot type %q for %s.", s.SlotType, meta.Name))
		} else {
			slotCounts[slotType]++
			if slotType != SlotWildcard && slotType != strings.ToLower(meta.Role) {
				errs = append(errs, fmt.Sprintf("%s is a %s and cannot fill the %s slot (use Wildcard).", meta.Name, meta.Role, slotType))
			}
		}

		teamCounts[meta.TeamID]++
		totalCost += meta.Price
		if s.IsIGL {
			iglCount++
		}
	}

	// Round to avoid binary floating-point edge cases on .5 VP prices.
	totalCost = math.Round(totalCost*10) / 10
	if totalCost > rules.MaxBudget+1e-9 {
		errs = append(errs, fmt.Sprintf("Squad cost %.1f VP exceeds %.1f VP budget.", totalCost, rules.MaxBudget))
	}

	if slotCounts[RoleDuelist] != rules.DuelistCount {
		errs = append(errs, fmt.Sprintf("Need exactly %d Duelist slot (got %d).", rules.DuelistCount, slotCounts[RoleDuelist]))
	}
	if slotCounts[RoleInitiator] != rules.InitiatorCount {
		errs = append(errs, fmt.Sprintf("Need exactly %d Initiator slot (got %d).", rules.InitiatorCount, slotCounts[RoleInitiator]))
	}
	if slotCounts[RoleController] != rules.ControllerCount {
		errs = append(errs, fmt.Sprintf("Need exactly %d Controller slot (got %d).", rules.ControllerCount, slotCounts[RoleController]))
	}
	if slotCounts[RoleSentinel] != rules.SentinelCount {
		errs = append(errs, fmt.Sprintf("Need exactly %d Sentinel slot (got %d).", rules.SentinelCount, slotCounts[RoleSentinel]))
	}
	if slotCounts[SlotWildcard] != rules.WildcardCount {
		errs = append(errs, fmt.Sprintf("Need exactly %d Wildcard slots (got %d).", rules.WildcardCount, slotCounts[SlotWildcard]))
	}

	if iglCount != rules.IGLPlayers {
		errs = append(errs, fmt.Sprintf("Must designate exactly %d IGL (got %d).", rules.IGLPlayers, iglCount))
	}

	for teamID, cnt := range teamCounts {
		if cnt > rules.MaxPlayersPerVctTeam {
			errs = append(errs, fmt.Sprintf("At most %d players allowed from the same VCT team (team %s has %d).", rules.MaxPlayersPerVctTeam, teamID, cnt))
		}
	}

	if len(prevBaselineIDs) > 0 {
		for pid := range seenPlayers {
			if !prevBaselineIDs[pid] {
				transfersUsed++
			}
		}
		if enforceTransfers && transfersUsed > rules.TransfersPerGameweek {
			errs = append(errs, fmt.Sprintf("Used %d transfers, exceeding the %d free transfers limit for this gameweek.", transfersUsed, rules.TransfersPerGameweek))
		}
	}

	return transfersUsed, totalCost, errs
}

// TeamGameweekScore sums all starters' capped GW points with the IGL doubled (2x, positive or negative).
func TeamGameweekScore(slots []RosterSlot, playerGWPoints map[string]int) int {
	total := 0
	for _, s := range slots {
		pts := playerGWPoints[s.PlayerID]
		total += pts
		if s.IsIGL {
			total += pts
		}
	}
	return total
}

// PlayerAnalytics mirrors the client-side VFL rating formulas recovered from chunk 356.
type PlayerAnalytics struct {
	AvgPoints     float64 `json:"avgPoints"`
	Consistency   float64 `json:"consistency"`   // 0..10 scale
	ValueRating   float64 `json:"valueRating"`   // 0..10 scale
	OverallRating float64 `json:"overallRating"` // 1..10 scale
}

func ComputePlayerAnalytics(matchTotals []int, price float64) PlayerAnalytics {
	if len(matchTotals) == 0 {
		return PlayerAnalytics{Consistency: 10, OverallRating: 1}
	}
	sum := 0.0
	for _, t := range matchTotals {
		sum += float64(t)
	}
	avg := sum / float64(len(matchTotals))

	consRaw := 1.0
	if len(matchTotals) >= 2 {
		varSum := 0.0
		for _, t := range matchTotals {
			d := float64(t) - avg
			varSum += d * d
		}
		variance := varSum / float64(len(matchTotals))
		consRaw = math.Max(0, 1.0-variance/100.0)
	}

	var valComp float64
	if price <= 0 {
		valComp = 0.3
	} else if price == 15 {
		valComp = math.Min(1.2, avg/14.0)
	} else {
		ratio := avg / price
		if ratio >= 0.95 {
			valComp = math.Min(1.2, 0.75+(ratio-0.95)*0.5)
		} else {
			valComp = math.Max(0.3, (ratio/0.95)*0.75)
		}
	}

	overall := math.Round((0.6*math.Min(1.0, avg/16.0)+0.35*valComp+0.05*consRaw)*100) / 10.0
	overall = math.Min(10.0, math.Max(1.0, overall))

	valueRating := 0.0
	if avg > 0 && price > 0 {
		valueRating = math.Round(math.Max(1.0, math.Min(10.0, (avg/price)*7.5))*10) / 10.0
	}

	return PlayerAnalytics{
		AvgPoints:     math.Round(avg*10) / 10.0,
		Consistency:   math.Round(consRaw * 10),
		ValueRating:   valueRating,
		OverallRating: overall,
	}
}
