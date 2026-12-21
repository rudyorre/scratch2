package store

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/rudyorre/scratch2/snippets/vfl-americas/internal/scoring"
	"github.com/rudyorre/scratch2/snippets/vfl-americas/internal/vlr"
)

func TestStore_SeedPersistenceAndSixPlusManagers(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "vfl.db")

	st, err := Open(dbPath)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}

	ev, err := st.GetEventState(ctx)
	if err != nil {
		t.Fatalf("GetEventState: %v", err)
	}
	if ev.Region != "Americas" || ev.VLREventID != "3178" || ev.Rules.MinLeagueManagers != 6 || ev.LeagueReady {
		t.Fatalf("unexpected initial state: %+v", ev)
	}

	teams, err := st.ListTeams(ctx)
	if err != nil || len(teams) != 12 {
		t.Fatalf("expected 12 VCT 2027 Americas teams, got %d (err=%v)", len(teams), err)
	}
	players, err := st.ListPlayers(ctx)
	if err != nil || len(players) < 50 {
		t.Fatalf("expected 50+ active 2027 Americas players, got %d (err=%v)", len(players), err)
	}
	matches, err := st.ListMatches(ctx, 0)
	if err != nil || len(matches) != 31 {
		t.Fatalf("expected 31 VCT 2027 Kickoff matches, got %d (err=%v)", len(matches), err)
	}

	// Verify 2027 roster freshness (OXY & keiko on SEN, zekken on NRG)
	byName := map[string]PlayerView{}
	for _, p := range players {
		byName[p.Name] = p
	}
	if byName["OXY"].TeamShort != "SEN" || byName["keiko"].TeamShort != "SEN" || byName["zekken"].TeamShort != "NRG" {
		t.Fatalf("expected updated 2027 rosters: OXY=%s keiko=%s zekken=%s", byName["OXY"].TeamShort, byName["keiko"].TeamShort, byName["zekken"].TeamShort)
	}

	// Simulate ingesting a live scraped GW1 match (SRB vs SEN, including a stand-in subbing for johnqt!)
	srbPlayers := []PlayerView{}
	senPlayers := []PlayerView{}
	for _, p := range players {
		if p.TeamShort == "SRB" {
			srbPlayers = append(srbPlayers, p)
		} else if p.TeamShort == "SEN" {
			senPlayers = append(senPlayers, p)
		}
	}
	var simStats []scoring.PlayerMatchInput
	for i, p := range srbPlayers {
		simStats = append(simStats, scoring.PlayerMatchInput{
			PlayerID: p.ID, PlayerName: p.Name, TeamID: "team1",
			MapKills: []int{12, 10}, Rating: 0.90 + float64(i)*0.02, ACS: 180 + i*10,
		})
	}
	for i, p := range senPlayers {
		pid, pname := p.ID, p.Name
		if p.Name == "johnqt" {
			pid, pname = "999999", "ZellsisSub" // test automatic stand-in attribution!
		}
		simStats = append(simStats, scoring.PlayerMatchInput{
			PlayerID: pid, PlayerName: pname, TeamID: "team2",
			MapKills: []int{18, 20}, Rating: 1.15 + float64(i)*0.1, ACS: 210 + i*15, K4: 1,
		})
	}

	mv, err := st.IngestScrapedMatch(ctx, &vlr.ScrapedMatch{
		VLRMatchID:  "801942",
		VLRURL:      "https://www.vlr.gg/801942/shopify-rebellion-black-vs-sentinels-vct-2027-americas-kickoff-ur1",
		Team1Name:   "Shopify Rebellion Black",
		Team2Name:   "Sentinels",
		Team1Tag:    "SRB",
		Team2Tag:    "SEN",
		Team1Score:  0,
		Team2Score:  2,
		Maps:        []scoring.MapScore{{Name: "Haven", Team1Score: 6, Team2Score: 13}, {Name: "Split", Team1Score: 8, Team2Score: 13}},
		PlayerStats: simStats,
	}, 1)
	if err != nil || !mv.IsComplete || len(mv.Scores) != 10 {
		t.Fatalf("IngestScrapedMatch: mv=%+v err=%v", mv, err)
	}

	// Verify stand-in attribution credited johnqt cleanly.
	players, _ = st.ListPlayers(ctx)
	byName = map[string]PlayerView{}
	for _, p := range players {
		byName[p.Name] = p
	}
	if byName["johnqt"].CurrentGWPoints <= 0 || len(byName["johnqt"].History) == 0 || byName["johnqt"].History[0].StandInName != "ZellsisSub" {
		t.Fatalf("expected johnqt stand-in attribution, got %+v", byName["johnqt"])
	}

	// Pick 7 managers with valid 6-player squads <= 50 VP.
	pickByRole := func(role string) []PlayerView {
		var out []PlayerView
		for _, p := range players {
			if p.Role == role {
				out = append(out, p)
			}
		}
		return out
	}
	duelists := pickByRole(scoring.RoleDuelist)
	initiators := pickByRole(scoring.RoleInitiator)
	controllers := pickByRole(scoring.RoleController)
	sentinels := pickByRole(scoring.RoleSentinel)

	buildSquad := func(offset int) []scoring.RosterSlot {
		teamUsed := map[string]int{}
		seen := map[string]bool{}
		budget := 0.0
		var slots []scoring.RosterSlot
		addFrom := func(pool []PlayerView, slotType string, startIdx int) {
			for k := 0; k < len(pool); k++ {
				p := pool[len(pool)-1-((startIdx+k)%len(pool))]
				if seen[p.ID] || teamUsed[p.TeamID] >= 2 || budget+p.Price > 50.0 {
					continue
				}
				seen[p.ID] = true
				teamUsed[p.TeamID]++
				budget += p.Price
				slots = append(slots, scoring.RosterSlot{PlayerID: p.ID, SlotType: slotType, IsIGL: len(slots) == 0})
				return
			}
		}
		addFrom(duelists, scoring.RoleDuelist, offset)
		addFrom(initiators, scoring.RoleInitiator, offset)
		addFrom(controllers, scoring.RoleController, offset)
		addFrom(sentinels, scoring.RoleSentinel, offset)
		addFrom(players, scoring.SlotWildcard, offset+1)
		addFrom(players, scoring.SlotWildcard, offset+5)
		return slots
	}

	handles := []string{"rudy", "alex", "maya", "kev", "sam", "kai", "jordan"}
	for i, h := range handles {
		if _, err := st.JoinManager(ctx, h, h+" FC"); err != nil {
			t.Fatalf("JoinManager(%s): %v", h, err)
		}
		view, errs, err := st.SaveRoster(ctx, h, h+" FC", buildSquad(i))
		if err != nil || len(errs) > 0 || len(view.Slots) != 6 {
			t.Fatalf("SaveRoster(%s): err=%v valErrs=%v", h, err, errs)
		}
		evNow, _ := st.GetEventState(ctx)
		if i < 5 && evNow.LeagueReady {
			t.Fatalf("league should not be ready at %d valid squads", i+1)
		}
		if i >= 5 && !evNow.LeagueReady {
			t.Fatalf("league should be ready at %d valid squads", i+1)
		}
	}

	ev2, err := st.AdvanceGameweek(ctx)
	if err != nil || ev2.CurrentGameweek != 2 {
		t.Fatalf("AdvanceGameweek: %+v err=%v", ev2, err)
	}
	lbBefore, gw, err := st.GetLeaderboard(ctx, 0)
	if err != nil || gw != 2 || len(lbBefore) != 7 || lbBefore[0].PrevRank == 0 {
		t.Fatalf("GetLeaderboard: len=%d gw=%d err=%v top=%+v", len(lbBefore), gw, err, lbBefore)
	}

	// Verify persistence across DB restart.
	if err := st.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	st2, err := Open(dbPath)
	if err != nil {
		t.Fatalf("Reopen: %v", err)
	}
	defer st2.Close()

	lbAfter, gw2, err := st2.GetLeaderboard(ctx, 0)
	if err != nil || gw2 != 2 || len(lbAfter) != 7 || lbAfter[0].ManagerID != lbBefore[0].ManagerID {
		t.Fatalf("Reopened leaderboard mismatch: %+v vs %+v", lbAfter, lbBefore)
	}
}
