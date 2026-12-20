package scoring

import "testing"

func TestKillPointsForMap(t *testing.T) {
	cases := []struct {
		kills int
		want  int
	}{
		{0, -3},
		{1, -1},
		{4, -1},
		{5, 0},
		{9, 0},
		{10, 1},
		{14, 1},
		{15, 2},
		{19, 2},
		{20, 3},
		{24, 3},
		{25, 4},
		{31, 5},
	}
	for _, tc := range cases {
		if got := KillPointsForMap(tc.kills); got != tc.want {
			t.Errorf("KillPointsForMap(%d) = %d, want %d", tc.kills, got, tc.want)
		}
	}
}

func TestTeamMapPoints_VerifiedMatches(t *testing.T) {
	// 100T vs KRU (GW2): 13-0, 13-10 => 100T gets 9, KRU gets -5.
	m130 := []MapScore{
		{Name: "Map1", Team1Score: 13, Team2Score: 0},
		{Name: "Map2", Team1Score: 13, Team2Score: 10},
	}
	if got := TeamMapPoints(m130, true); got != 9 {
		t.Errorf("100T 13-0 + 13-10 sweep = %d, want 9", got)
	}
	if got := TeamMapPoints(m130, false); got != -5 {
		t.Errorf("KRU 0-13 + 10-13 loss = %d, want -5", got)
	}

	// NRG vs EG (GW4): 13-1 (+1+2=3), 13-7 (+1+1=2), 2-0 sweep (+2) => 7; EG loses by 12 (-1) and 6 (0) => -1.
	nrgEG := []MapScore{
		{Name: "Map1", Team1Score: 13, Team2Score: 1},
		{Name: "Map2", Team1Score: 13, Team2Score: 7},
	}
	if got := TeamMapPoints(nrgEG, true); got != 7 {
		t.Errorf("NRG 13-1 + 13-7 sweep = %d, want 7", got)
	}
	if got := TeamMapPoints(nrgEG, false); got != -1 {
		t.Errorf("EG 1-13 + 7-13 loss = %d, want -1", got)
	}

	// LEV vs FUR (GW1): 13-8, 1-13, 13-8 => both teams get 3.
	levFur := []MapScore{
		{Name: "Haven", Team1Score: 13, Team2Score: 8},
		{Name: "Sunset", Team1Score: 1, Team2Score: 13},
		{Name: "Split", Team1Score: 13, Team2Score: 8},
	}
	if got := TeamMapPoints(levFur, true); got != 3 {
		t.Errorf("LEV 2-1 = %d, want 3", got)
	}
	if got := TeamMapPoints(levFur, false); got != 3 {
		t.Errorf("FUR 1-2 = %d, want 3", got)
	}

	// Bo5 3-0 sweep (three tight 13-11 maps): 3 wins (+3) + 3-0 bonus (+4) = 7.
	bo5 := []MapScore{
		{Name: "M1", Team1Score: 13, Team2Score: 11},
		{Name: "M2", Team1Score: 13, Team2Score: 11},
		{Name: "M3", Team1Score: 13, Team2Score: 11},
	}
	if got := TeamMapPoints(bo5, true); got != 7 {
		t.Errorf("Bo5 3-0 = %d, want 7", got)
	}
}

func TestScoreMatch_TiebreakerAndThreshold(t *testing.T) {
	// Verified against NRG vs MIBR GW1: keiko (1.18, ACS 227) takes #1 (+3) over skuba (1.18, ACS 201) #2 (+2).
	res := ScoreMatch(MatchInput{
		Team1ID: "1034",
		Team2ID: "7386",
		Maps: []MapScore{
			{Name: "M1", Team1Score: 9, Team2Score: 13},
			{Name: "M2", Team1Score: 13, Team2Score: 11},
			{Name: "M3", Team1Score: 13, Team2Score: 4},
		},
		PlayerStats: []PlayerMatchInput{
			{PlayerID: "skuba", TeamID: "1034", MapKills: []int{13, 20, 15}, Rating: 1.18, ACS: 201, K4: 1},
			{PlayerID: "keiko", TeamID: "1034", MapKills: []int{15, 23, 13}, Rating: 1.18, ACS: 227, K4: 1},
			{PlayerID: "aspas", TeamID: "7386", MapKills: []int{25, 24, 9}, Rating: 1.15, ACS: 240, K4: 2},
			{PlayerID: "riens_sim", TeamID: "7386", MapKills: []int{20, 15, 10}, Rating: 1.80, ACS: 290},
		},
	})
	byID := map[string]PointBreakdown{}
	for _, r := range res {
		byID[r.PlayerID] = r
	}
	// riens_sim: #1 (+3) + 1.75+ (+2) = 5 bonus
	if got := byID["riens_sim"].BonusPoints; got != 5 {
		t.Errorf("1.80 #1 bonusPoints = %d, want 5", got)
	}
	// keiko: #2 (+2) ahead of skuba #3 (+1) due to higher ACS
	if byID["keiko"].RatingRank != 2 || byID["skuba"].RatingRank != 3 {
		t.Errorf("tiebreaker ranks: keiko=#%d, skuba=#%d, want #2 and #3", byID["keiko"].RatingRank, byID["skuba"].RatingRank)
	}
	if byID["keiko"].KillPoints != 7 || byID["keiko"].MapPoints != 3 {
		t.Errorf("keiko kill/map = (%d,%d), want (7,3)", byID["keiko"].KillPoints, byID["keiko"].MapPoints)
	}
}

func TestCapAndTeamScore_WithNegativeIGL(t *testing.T) {
	if got := CapGameweekScores([]int{5, 10, 8}, 2); got != 18 {
		t.Errorf("CapGameweekScores([5,10,8], 2) = %d, want 18", got)
	}
	slots := []RosterSlot{
		{PlayerID: "a", SlotType: RoleDuelist, IsIGL: true},
		{PlayerID: "b", SlotType: RoleInitiator, IsIGL: false},
	}
	// Negative IGL doubles negative points too (-4 * 2 + 10 = 2).
	if got := TeamGameweekScore(slots, map[string]int{"a": -4, "b": 10}); got != 2 {
		t.Errorf("TeamGameweekScore with negative IGL = %d, want 2", got)
	}
}

func TestValidateRoster(t *testing.T) {
	rules := DefaultAmericasRules()
	catalog := map[string]PlayerMeta{
		"p1": {ID: "p1", Name: "aspas", TeamID: "MIBR", Role: RoleDuelist, Price: 14},
		"p2": {ID: "p2", Name: "Asuna", TeamID: "100T", Role: RoleInitiator, Price: 8},
		"p3": {ID: "p3", Name: "bang", TeamID: "100T", Role: RoleController, Price: 8.5},
		"p4": {ID: "p4", Name: "bao", TeamID: "EG", Role: RoleSentinel, Price: 5},
		"p5": {ID: "p5", Name: "DaviH", TeamID: "LOUD", Role: RoleInitiator, Price: 5.5},
		"p6": {ID: "p6", Name: "Zellsis", TeamID: "C9", Role: RoleInitiator, Price: 6},
		"p7": {ID: "p7", Name: "Cryocells", TeamID: "100T", Role: RoleSentinel, Price: 12},
	}
	valid := []RosterSlot{
		{PlayerID: "p1", SlotType: RoleDuelist, IsIGL: true},
		{PlayerID: "p2", SlotType: RoleInitiator},
		{PlayerID: "p3", SlotType: RoleController},
		{PlayerID: "p4", SlotType: RoleSentinel},
		{PlayerID: "p5", SlotType: SlotWildcard},
		{PlayerID: "p6", SlotType: SlotWildcard},
	}
	transfers, cost, errs := ValidateRoster(rules, valid, catalog, nil, false)
	if len(errs) != 0 || cost != 47.0 || transfers != 0 {
		t.Fatalf("expected valid 47.0 VP squad, got cost=%.1f transfers=%d errs=%v", cost, transfers, errs)
	}

	// Exceeding max 2 per VCT team (3 from 100T) + over budget (54 VP)
	bad := append([]RosterSlot(nil), valid...)
	bad[3] = RosterSlot{PlayerID: "p7", SlotType: RoleSentinel}
	_, _, errs = ValidateRoster(rules, bad, catalog, nil, false)
	if len(errs) < 2 {
		t.Fatalf("expected budget + max-per-team errors, got %v", errs)
	}

	// Transfer limit check: replacing 4 players when limit is 3
	prev := map[string]bool{"p1": true, "p2": true, "x1": true, "x2": true, "x3": true, "x4": true}
	used, _, errs := ValidateRoster(rules, valid, catalog, prev, true)
	if used != 4 || len(errs) == 0 {
		t.Fatalf("expected 4 transfers error, got used=%d errs=%v", used, errs)
	}
}
