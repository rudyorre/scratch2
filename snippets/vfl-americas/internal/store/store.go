package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	_ "github.com/ncruces/go-sqlite3/driver"

	"github.com/rudyorre/scratch2/snippets/vfl-americas/internal/scoring"
	"github.com/rudyorre/scratch2/snippets/vfl-americas/internal/seed"
	"github.com/rudyorre/scratch2/snippets/vfl-americas/internal/vlr"
)

var (
	ErrNotFound      = errors.New("not found")
	ErrGameweekLock  = errors.New("gameweek is locked")
	ErrInvalidHandle = errors.New("handle must be 2-24 characters (letters, numbers, spaces, _, -, .)")
	reValidHandle    = regexp.MustCompile(`^[A-Za-z0-9 _.-]{2,24}$`)
)

type Store struct {
	db *sql.DB
}

type EventState struct {
	VLREventID      string             `json:"vlrEventId"`
	EventName       string             `json:"eventName"`
	Region          string             `json:"region"`
	CurrentGameweek int                `json:"currentGameweek"`
	TotalGameweeks  int                `json:"totalGameweeks"`
	IsLocked        bool               `json:"isLocked"`
	Rules           scoring.EventRules `json:"rules"`
	ManagerCount    int                `json:"managerCount"`
	ValidSquadCount int                `json:"validSquadCount"`
	LeagueReady     bool               `json:"leagueReady"`
	LastSyncedAt    int64              `json:"lastSyncedAt"`
	UpdatedAt       int64              `json:"updatedAt"`
}

type SyncEventReport struct {
	VLREventID    string `json:"vlrEventId"`
	EventName     string `json:"eventName"`
	TeamsSynced   int    `json:"teamsSynced"`
	PlayersSynced int    `json:"playersSynced"`
	MatchesSynced int    `json:"matchesSynced"`
	MatchesScored int    `json:"matchesScored"`
	SyncedAt      int64  `json:"syncedAt"`
}

type Team struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	ShortName string `json:"shortName"`
}

type PlayerMatchScore struct {
	MatchID     string  `json:"matchId"`
	Gameweek    int     `json:"gameweek"`
	Opponent    string  `json:"opponent"`
	KillPoints  int     `json:"killPoints"`
	MapPoints   int     `json:"mapPoints"`
	BonusPoints int     `json:"bonusPoints"`
	TotalPoints int     `json:"totalPoints"`
	Rating      float64 `json:"rating"`
	RatingRank  int     `json:"ratingRank"`
	StandInName string  `json:"standInName,omitempty"`
}

type PlayerView struct {
	ID              string                  `json:"id"`
	Name            string                  `json:"name"`
	TeamID          string                  `json:"teamId"`
	TeamName        string                  `json:"teamName"`
	TeamShort       string                  `json:"teamShort"`
	Role            string                  `json:"role"`
	Price           float64                 `json:"price"`
	RecentRating    float64                 `json:"recentRating"`
	RecentACS       float64                 `json:"recentAcs"`
	RecentKPR       float64                 `json:"recentKpr"`
	TopAgents       []string                `json:"topAgents"`
	CurrentGWPoints int                     `json:"currentGwPoints"`
	TotalPoints     int                     `json:"totalPoints"`
	KillPoints      int                     `json:"killPoints"`
	MapPoints       int                     `json:"mapPoints"`
	BonusPoints     int                     `json:"bonusPoints"`
	Analytics       scoring.PlayerAnalytics `json:"analytics"`
	History         []PlayerMatchScore      `json:"history"`
}

type MatchView struct {
	ID          string                   `json:"id"`
	VLRURL      string                   `json:"vlrUrl"`
	Gameweek    int                      `json:"gameweek"`
	ScheduledAt int64                    `json:"scheduledAt"`
	SeriesLabel string                   `json:"seriesLabel"`
	Team1       Team                     `json:"team1"`
	Team2       Team                     `json:"team2"`
	Team1Score  int                      `json:"team1Score"`
	Team2Score  int                      `json:"team2Score"`
	IsComplete  bool                     `json:"isComplete"`
	Maps        []scoring.MapScore       `json:"maps"`
	Scores      []MatchPlayerScoreDetail `json:"scores"`
}

type MatchPlayerScoreDetail struct {
	PlayerID    string  `json:"playerId"`
	PlayerName  string  `json:"playerName"`
	TeamShort   string  `json:"teamShort"`
	Role        string  `json:"role"`
	KillPoints  int     `json:"killPoints"`
	MapPoints   int     `json:"mapPoints"`
	BonusPoints int     `json:"bonusPoints"`
	TotalPoints int     `json:"totalPoints"`
	Rating      float64 `json:"rating"`
	RatingRank  int     `json:"ratingRank"`
	StandInName string  `json:"standInName,omitempty"`
}

type Manager struct {
	ID            string `json:"id"`
	Handle        string `json:"handle"`
	TeamName      string `json:"teamName"`
	FirstGameweek int    `json:"firstGameweek"`
	CreatedAt     int64  `json:"createdAt"`
}

type RosterSlotView struct {
	PlayerID   string  `json:"playerId"`
	PlayerName string  `json:"playerName"`
	TeamID     string  `json:"teamId"`
	TeamShort  string  `json:"teamShort"`
	Role       string  `json:"role"`
	Price      float64 `json:"price"`
	SlotType   string  `json:"slotType"`
	IsIGL      bool    `json:"isIgl"`
	BasePoints int     `json:"basePoints"`
	Points     int     `json:"points"` // 2x if IsIGL
}

type ManagerRosterView struct {
	Manager          Manager          `json:"manager"`
	Gameweek         int              `json:"gameweek"`
	Slots            []RosterSlotView `json:"slots"`
	BaselineIDs      []string         `json:"baselineIds"`
	TotalCost        float64          `json:"totalCost"`
	RemainingBudget  float64          `json:"remainingBudget"`
	TransfersUsed    int              `json:"transfersUsed"`
	TransfersAllowed int              `json:"transfersAllowed"`
	UnlimitedXfers   bool             `json:"unlimitedTransfers"`
	GWPoints         int              `json:"gwPoints"`
	TotalPoints      int              `json:"totalPoints"`
}

type LeaderboardEntry struct {
	Rank          int    `json:"rank"`
	PrevRank      int    `json:"prevRank"`
	RankDelta     int    `json:"rankDelta"` // positive = moved up
	ManagerID     string `json:"managerId"`
	Handle        string `json:"handle"`
	TeamName      string `json:"teamName"`
	IGLPlayerID   string `json:"iglPlayerId"`
	IGLPlayerName string `json:"iglPlayerName"`
	GWPoints      int    `json:"gwPoints"`
	TotalPoints   int    `json:"totalPoints"`
	HasSquad      bool   `json:"hasSquad"`
}

const schemaSQL = `
CREATE TABLE IF NOT EXISTS event_state (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	vlr_event_id TEXT NOT NULL DEFAULT '3178',
	event_name TEXT NOT NULL,
	region TEXT NOT NULL,
	current_gameweek INTEGER NOT NULL,
	total_gameweeks INTEGER NOT NULL,
	is_locked INTEGER NOT NULL DEFAULT 0,
	rules_json TEXT NOT NULL,
	last_synced_at INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS vct_teams (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	short_name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vct_players (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	team_id TEXT NOT NULL REFERENCES vct_teams(id),
	role TEXT NOT NULL,
	price REAL NOT NULL,
	recent_rating REAL NOT NULL DEFAULT 1.0,
	recent_acs REAL NOT NULL DEFAULT 195.0,
	recent_kpr REAL NOT NULL DEFAULT 0.68,
	top_agents_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS matches (
	id TEXT PRIMARY KEY,
	vlr_url TEXT NOT NULL,
	gameweek INTEGER NOT NULL,
	scheduled_at INTEGER NOT NULL,
	series_label TEXT NOT NULL DEFAULT '',
	team1_id TEXT NOT NULL DEFAULT '',
	team2_id TEXT NOT NULL DEFAULT '',
	team1_name TEXT NOT NULL DEFAULT 'TBD',
	team2_name TEXT NOT NULL DEFAULT 'TBD',
	team1_score INTEGER NOT NULL DEFAULT 0,
	team2_score INTEGER NOT NULL DEFAULT 0,
	is_complete INTEGER NOT NULL DEFAULT 0,
	maps_json TEXT NOT NULL DEFAULT '[]',
	raw_stats_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS player_match_points (
	match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
	player_id TEXT NOT NULL REFERENCES vct_players(id),
	gameweek INTEGER NOT NULL,
	team_id TEXT NOT NULL,
	kill_points INTEGER NOT NULL,
	map_points INTEGER NOT NULL,
	bonus_points INTEGER NOT NULL,
	total_points INTEGER NOT NULL,
	rating REAL NOT NULL,
	rating_rank INTEGER NOT NULL,
	stand_in_name TEXT NOT NULL DEFAULT '',
	PRIMARY KEY (match_id, player_id)
);

CREATE TABLE IF NOT EXISTS managers (
	id TEXT PRIMARY KEY,
	handle TEXT NOT NULL,
	team_name TEXT NOT NULL,
	first_gameweek INTEGER NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS manager_rosters (
	manager_id TEXT NOT NULL REFERENCES managers(id) ON DELETE CASCADE,
	gameweek INTEGER NOT NULL,
	player_id TEXT NOT NULL REFERENCES vct_players(id),
	slot_type TEXT NOT NULL,
	is_igl INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (manager_id, gameweek, player_id)
);

CREATE TABLE IF NOT EXISTS roster_baselines (
	manager_id TEXT NOT NULL REFERENCES managers(id) ON DELETE CASCADE,
	gameweek INTEGER NOT NULL,
	player_id TEXT NOT NULL REFERENCES vct_players(id),
	PRIMARY KEY (manager_id, gameweek, player_id)
);

CREATE TABLE IF NOT EXISTS leaderboard_snapshots (
	manager_id TEXT NOT NULL REFERENCES managers(id) ON DELETE CASCADE,
	gameweek INTEGER NOT NULL,
	gw_points INTEGER NOT NULL,
	total_points INTEGER NOT NULL,
	rank INTEGER NOT NULL,
	prev_rank INTEGER NOT NULL DEFAULT 0,
	igl_player_id TEXT NOT NULL DEFAULT '',
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (manager_id, gameweek)
);

CREATE INDEX IF NOT EXISTS idx_pmp_gw ON player_match_points(gameweek, player_id);
CREATE INDEX IF NOT EXISTS idx_rosters_gw ON manager_rosters(gameweek, manager_id);
CREATE INDEX IF NOT EXISTS idx_snapshots_gw ON leaderboard_snapshots(gameweek, rank);
`

func Open(dbPath string) (*Store, error) {
	if dbPath != ":memory:" {
		if err := os.MkdirAll(filepath.Dir(dbPath), 0o755); err != nil {
			return nil, fmt.Errorf("mkdir db dir: %w", err)
		}
	}
	db, err := sql.Open("sqlite3", dbPath)
	if err != nil {
		return nil, fmt.Errorf("open sqlite: %w", err)
	}
	db.SetMaxOpenConns(1)

	for _, pragma := range []string{
		"PRAGMA journal_mode = WAL;",
		"PRAGMA synchronous = NORMAL;",
		"PRAGMA busy_timeout = 5000;",
		"PRAGMA foreign_keys = ON;",
	} {
		if _, err := db.Exec(pragma); err != nil {
			db.Close()
			return nil, fmt.Errorf("exec %s: %w", pragma, err)
		}
	}

	if _, err := db.Exec(schemaSQL); err != nil {
		db.Close()
		return nil, fmt.Errorf("init schema: %w", err)
	}

	s := &Store{db: db}
	if err := s.ensureSeeded(context.Background()); err != nil {
		db.Close()
		return nil, fmt.Errorf("seed db: %w", err)
	}
	return s, nil
}

func (s *Store) Close() error {
	return s.db.Close()
}

func (s *Store) ensureSeeded(ctx context.Context) error {
	var cnt int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM event_state`).Scan(&cnt); err != nil {
		return err
	}
	if cnt > 0 {
		return nil
	}

	ds, err := seed.LoadAmericas2027Kickoff()
	if err != nil {
		return fmt.Errorf("load americas 2027 seed: %w", err)
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	rulesJSON, err := json.Marshal(ds.Settings)
	if err != nil {
		return err
	}
	totalGWs := 4
	for _, m := range ds.Matches {
		if m.Gameweek > totalGWs {
			totalGWs = m.Gameweek
		}
	}
	now := time.Now().Unix()

	if _, err := tx.ExecContext(ctx, `
		INSERT INTO event_state (id, vlr_event_id, event_name, region, current_gameweek, total_gameweeks, is_locked, rules_json, last_synced_at, updated_at)
		VALUES (1, ?, ?, ?, 1, ?, 0, ?, ?, ?)
	`, ds.VLREventID, ds.EventName, ds.Region, totalGWs, string(rulesJSON), now, now); err != nil {
		return err
	}

	for _, t := range ds.Teams {
		if _, err := tx.ExecContext(ctx, `INSERT INTO vct_teams (id, name, short_name) VALUES (?, ?, ?)`, t.ID, t.Name, t.ShortName); err != nil {
			return err
		}
	}

	teamPlayers := map[string][]string{}
	rostered := map[string]bool{}
	for _, p := range ds.Players {
		agJSON, _ := json.Marshal(p.TopAgents)
		if len(p.TopAgents) == 0 {
			agJSON = []byte("[]")
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO vct_players (id, name, team_id, role, price, recent_rating, recent_acs, recent_kpr, top_agents_json)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, p.ID, p.Name, p.TeamID, p.Role, p.Price, p.RecentRating, p.RecentACS, p.RecentKPR, string(agJSON)); err != nil {
			return err
		}
		teamPlayers[p.TeamID] = append(teamPlayers[p.TeamID], p.ID)
		rostered[p.ID] = true
	}

	for _, m := range ds.Matches {
		if err := upsertAndScoreMatchTx(ctx, tx, m, teamPlayers, rostered); err != nil {
			return fmt.Errorf("seed match %s: %w", m.ID, err)
		}
	}

	return tx.Commit()
}

func upsertAndScoreMatchTx(ctx context.Context, tx *sql.Tx, m seed.Match, teamPlayers map[string][]string, rostered map[string]bool) error {
	mapsJSON, err := json.Marshal(m.Maps)
	if err != nil {
		return err
	}
	statsJSON, err := json.Marshal(m.PlayerStats)
	if err != nil {
		return err
	}
	isComplete := 0
	if m.IsComplete {
		isComplete = 1
	}
	t1Name := m.Team1Name
	if t1Name == "" {
		t1Name = "TBD"
	}
	t2Name := m.Team2Name
	if t2Name == "" {
		t2Name = "TBD"
	}

	if _, err := tx.ExecContext(ctx, `
		INSERT INTO matches (id, vlr_url, gameweek, scheduled_at, series_label, team1_id, team2_id, team1_name, team2_name, team1_score, team2_score, is_complete, maps_json, raw_stats_json)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			vlr_url=excluded.vlr_url,
			gameweek=excluded.gameweek,
			scheduled_at=excluded.scheduled_at,
			series_label=CASE WHEN excluded.series_label != '' THEN excluded.series_label ELSE matches.series_label END,
			team1_id=excluded.team1_id,
			team2_id=excluded.team2_id,
			team1_name=excluded.team1_name,
			team2_name=excluded.team2_name,
			team1_score=excluded.team1_score,
			team2_score=excluded.team2_score,
			is_complete=excluded.is_complete,
			maps_json=CASE WHEN excluded.maps_json != '[]' AND excluded.maps_json != 'null' THEN excluded.maps_json ELSE matches.maps_json END,
			raw_stats_json=CASE WHEN excluded.raw_stats_json != '[]' AND excluded.raw_stats_json != 'null' THEN excluded.raw_stats_json ELSE matches.raw_stats_json END
	`, m.ID, m.VLRURL, m.Gameweek, m.ScheduledAt, m.SeriesLabel, m.Team1ID, m.Team2ID, t1Name, t2Name, m.Team1Score, m.Team2Score, isComplete, string(mapsJSON), string(statsJSON)); err != nil {
		return err
	}

	if !m.IsComplete || len(m.PlayerStats) == 0 {
		return nil
	}

	if _, err := tx.ExecContext(ctx, `DELETE FROM player_match_points WHERE match_id = ?`, m.ID); err != nil {
		return err
	}

	breakdowns := scoring.ScoreMatch(scoring.MatchInput{
		Team1ID:     m.Team1ID,
		Team2ID:     m.Team2ID,
		Maps:        m.Maps,
		PlayerStats: m.PlayerStats,
	})

	// Detect temporary stand-ins per team and attribute cleanly to missing rostered starters.
	playedByTeam := map[string]map[string]bool{}
	nameByPlayer := map[string]string{}
	for _, ps := range m.PlayerStats {
		if playedByTeam[ps.TeamID] == nil {
			playedByTeam[ps.TeamID] = map[string]bool{}
		}
		playedByTeam[ps.TeamID][ps.PlayerID] = true
		nameByPlayer[ps.PlayerID] = ps.PlayerName
	}

	missingRostered := map[string][]string{}
	for _, tid := range []string{m.Team1ID, m.Team2ID} {
		if tid == "" {
			continue
		}
		for _, pid := range teamPlayers[tid] {
			if !playedByTeam[tid][pid] {
				missingRostered[tid] = append(missingRostered[tid], pid)
			}
		}
	}

	for _, b := range breakdowns {
		targetPID := b.PlayerID
		standInName := ""
		if !rostered[targetPID] {
			if len(missingRostered[b.TeamID]) > 0 {
				targetPID = missingRostered[b.TeamID][0]
				missingRostered[b.TeamID] = missingRostered[b.TeamID][1:]
				standInName = nameByPlayer[b.PlayerID]
			} else {
				continue
			}
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO player_match_points (match_id, player_id, gameweek, team_id, kill_points, map_points, bonus_points, total_points, rating, rating_rank, stand_in_name)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(match_id, player_id) DO UPDATE SET
				kill_points=excluded.kill_points,
				map_points=excluded.map_points,
				bonus_points=excluded.bonus_points,
				total_points=excluded.total_points,
				rating=excluded.rating,
				rating_rank=excluded.rating_rank,
				stand_in_name=excluded.stand_in_name
		`, m.ID, targetPID, m.Gameweek, b.TeamID, b.KillPoints, b.MapPoints, b.BonusPoints, b.TotalPoints, b.Rating, b.RatingRank, standInName); err != nil {
			return err
		}
	}
	return nil
}

// SyncEventFromVLR live-scrapes participating teams, active rosters, recent VLR form, and match schedule
// from VLR.gg, automatically scores any newly completed matches, and refreshes persisted leaderboard snapshots.
func (s *Store) SyncEventFromVLR(ctx context.Context, eventID string) (*SyncEventReport, error) {
	st, err := s.GetEventState(ctx)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(eventID) == "" {
		eventID = st.VLREventID
	}

	snap, err := vlr.FetchEventSnapshot(ctx, nil, eventID)
	if err != nil {
		return nil, err
	}

	now := time.Now().Unix()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	for _, t := range snap.Teams {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO vct_teams (id, name, short_name) VALUES (?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET name=excluded.name, short_name=excluded.short_name
		`, t.ID, t.Name, t.ShortName); err != nil {
			return nil, err
		}
	}

	// Preserve existing prices for already-known players so mid-event syncs never break saved 50 VP budgets.
	for _, p := range snap.Players {
		agJSON, _ := json.Marshal(p.TopAgents)
		if len(p.TopAgents) == 0 {
			agJSON = []byte("[]")
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO vct_players (id, name, team_id, role, price, recent_rating, recent_acs, recent_kpr, top_agents_json)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET
				name=excluded.name,
				team_id=excluded.team_id,
				role=excluded.role,
				recent_rating=excluded.recent_rating,
				recent_acs=excluded.recent_acs,
				recent_kpr=excluded.recent_kpr,
				top_agents_json=excluded.top_agents_json
		`, p.ID, p.Name, p.TeamID, p.Role, p.Price, p.RecentRating, p.RecentACS, p.RecentKPR, string(agJSON)); err != nil {
			return nil, err
		}
	}

	// Identify matches already scored so we only scrape box scores for newly completed ones.
	scoredSet := map[string]bool{}
	scRows, err := tx.QueryContext(ctx, `SELECT DISTINCT match_id FROM player_match_points`)
	if err != nil {
		return nil, err
	}
	for scRows.Next() {
		var mid string
		if err := scRows.Scan(&mid); err == nil {
			scoredSet[mid] = true
		}
	}
	scRows.Close()

	teamPlayers, rostered, err := loadTeamPlayersTx(ctx, tx)
	if err != nil {
		return nil, err
	}

	totalGWs := st.TotalGameweeks
	var pendingToScore []vlr.EventMatch
	for _, m := range snap.Matches {
		if m.Gameweek > totalGWs {
			totalGWs = m.Gameweek
		}
		sm := seed.Match{
			ID:          m.ID,
			VLRURL:      m.VLRURL,
			Gameweek:    m.Gameweek,
			ScheduledAt: m.ScheduledAt,
			SeriesLabel: m.SeriesLabel,
			Team1ID:     m.Team1ID,
			Team2ID:     m.Team2ID,
			Team1Name:   m.Team1Name,
			Team2Name:   m.Team2Name,
			IsComplete:  m.IsComplete,
			Team1Score:  m.Team1Score,
			Team2Score:  m.Team2Score,
		}
		if err := upsertAndScoreMatchTx(ctx, tx, sm, teamPlayers, rostered); err != nil {
			return nil, err
		}
		if m.IsComplete && !scoredSet[m.ID] && m.Team1ID != "" && m.Team2ID != "" {
			pendingToScore = append(pendingToScore, m)
		}
	}

	if _, err := tx.ExecContext(ctx, `
		UPDATE event_state SET vlr_event_id = ?, event_name = ?, total_gameweeks = ?, last_synced_at = ?, updated_at = ?
		WHERE id = 1
	`, snap.EventID, snap.EventName, totalGWs, now, now); err != nil {
		return nil, err
	}

	if err := tx.Commit(); err != nil {
		return nil, err
	}

	// Politely scrape & score any newly completed matches outside the write tx.
	scoredNow := 0
	for _, m := range pendingToScore {
		select {
		case <-ctx.Done():
			break
		case <-time.After(250 * time.Millisecond):
		}
		if _, err := s.SyncVLRMatch(ctx, m.VLRURL, m.Gameweek); err == nil {
			scoredNow++
		}
	}

	return &SyncEventReport{
		VLREventID:    snap.EventID,
		EventName:     snap.EventName,
		TeamsSynced:   len(snap.Teams),
		PlayersSynced: len(snap.Players),
		MatchesSynced: len(snap.Matches),
		MatchesScored: scoredNow,
		SyncedAt:      now,
	}, nil
}

func (s *Store) GetEventState(ctx context.Context) (*EventState, error) {
	var st EventState
	var isLocked int
	var rulesJSON string
	err := s.db.QueryRowContext(ctx, `
		SELECT vlr_event_id, event_name, region, current_gameweek, total_gameweeks, is_locked, rules_json, last_synced_at, updated_at
		FROM event_state WHERE id = 1
	`).Scan(&st.VLREventID, &st.EventName, &st.Region, &st.CurrentGameweek, &st.TotalGameweeks, &isLocked, &rulesJSON, &st.LastSyncedAt, &st.UpdatedAt)
	if err != nil {
		return nil, err
	}
	st.IsLocked = isLocked != 0
	if err := json.Unmarshal([]byte(rulesJSON), &st.Rules); err != nil {
		return nil, err
	}
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM managers`).Scan(&st.ManagerCount); err != nil {
		return nil, err
	}
	if err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM (
			SELECT manager_id FROM manager_rosters WHERE gameweek = ?
			GROUP BY manager_id HAVING COUNT(*) = ?
		)
	`, st.CurrentGameweek, st.Rules.MaxPlayersInTeam).Scan(&st.ValidSquadCount); err != nil {
		return nil, err
	}
	st.LeagueReady = st.ValidSquadCount >= st.Rules.MinLeagueManagers
	return &st, nil
}

func (s *Store) ListTeams(ctx context.Context) ([]Team, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, name, short_name FROM vct_teams ORDER BY name ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Team
	for rows.Next() {
		var t Team
		if err := rows.Scan(&t.ID, &t.Name, &t.ShortName); err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

func (s *Store) ListPlayers(ctx context.Context) ([]PlayerView, error) {
	st, err := s.GetEventState(ctx)
	if err != nil {
		return nil, err
	}

	rows, err := s.db.QueryContext(ctx, `
		SELECT p.id, p.name, p.team_id, t.name, t.short_name, p.role, p.price,
		       p.recent_rating, p.recent_acs, p.recent_kpr, p.top_agents_json
		FROM vct_players p
		JOIN vct_teams t ON t.id = p.team_id
		ORDER BY p.price DESC, p.recent_rating DESC, p.name ASC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	players := []PlayerView{}
	byID := map[string]int{}
	for rows.Next() {
		var p PlayerView
		var agJSON string
		if err := rows.Scan(&p.ID, &p.Name, &p.TeamID, &p.TeamName, &p.TeamShort, &p.Role, &p.Price, &p.RecentRating, &p.RecentACS, &p.RecentKPR, &agJSON); err != nil {
			return nil, err
		}
		_ = json.Unmarshal([]byte(agJSON), &p.TopAgents)
		if p.TopAgents == nil {
			p.TopAgents = []string{}
		}
		p.History = []PlayerMatchScore{}
		byID[p.ID] = len(players)
		players = append(players, p)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	mRows, err := s.db.QueryContext(ctx, `
		SELECT pmp.match_id, pmp.player_id, pmp.gameweek,
		       CASE WHEN m.team1_id = pmp.team_id THEN COALESCE(t2.short_name, m.team2_name) ELSE COALESCE(t1.short_name, m.team1_name) END AS opp,
		       pmp.kill_points, pmp.map_points, pmp.bonus_points, pmp.total_points,
		       pmp.rating, pmp.rating_rank, pmp.stand_in_name
		FROM player_match_points pmp
		JOIN matches m ON m.id = pmp.match_id
		LEFT JOIN vct_teams t1 ON t1.id = m.team1_id
		LEFT JOIN vct_teams t2 ON t2.id = m.team2_id
		ORDER BY pmp.gameweek ASC, m.scheduled_at ASC
	`)
	if err != nil {
		return nil, err
	}
	defer mRows.Close()

	gwBuckets := map[string]map[int][]int{}
	allTotals := map[string][]int{}
	for mRows.Next() {
		var pid string
		var ms PlayerMatchScore
		if err := mRows.Scan(&ms.MatchID, &pid, &ms.Gameweek, &ms.Opponent, &ms.KillPoints, &ms.MapPoints, &ms.BonusPoints, &ms.TotalPoints, &ms.Rating, &ms.RatingRank, &ms.StandInName); err != nil {
			return nil, err
		}
		idx, ok := byID[pid]
		if !ok {
			continue
		}
		players[idx].History = append(players[idx].History, ms)
		players[idx].KillPoints += ms.KillPoints
		players[idx].MapPoints += ms.MapPoints
		players[idx].BonusPoints += ms.BonusPoints
		allTotals[pid] = append(allTotals[pid], ms.TotalPoints)
		if gwBuckets[pid] == nil {
			gwBuckets[pid] = map[int][]int{}
		}
		gwBuckets[pid][ms.Gameweek] = append(gwBuckets[pid][ms.Gameweek], ms.TotalPoints)
	}
	if err := mRows.Err(); err != nil {
		return nil, err
	}

	for i := range players {
		pid := players[i].ID
		totalCapped := 0
		for gw, vals := range gwBuckets[pid] {
			capped := scoring.CapGameweekScores(vals, st.Rules.MaxGamesCountedPerGW)
			totalCapped += capped
			if gw == st.CurrentGameweek {
				players[i].CurrentGWPoints = capped
			}
		}
		players[i].TotalPoints = totalCapped
		players[i].Analytics = scoring.ComputePlayerAnalytics(allTotals[pid], players[i].Price)
	}
	return players, nil
}

func (s *Store) ListMatches(ctx context.Context, gameweek int) ([]MatchView, error) {
	query := `
		SELECT m.id, m.vlr_url, m.gameweek, m.scheduled_at, m.series_label,
		       m.team1_id, COALESCE(t1.name, m.team1_name), COALESCE(t1.short_name, m.team1_name),
		       m.team2_id, COALESCE(t2.name, m.team2_name), COALESCE(t2.short_name, m.team2_name),
		       m.team1_score, m.team2_score, m.is_complete, m.maps_json
		FROM matches m
		LEFT JOIN vct_teams t1 ON t1.id = m.team1_id
		LEFT JOIN vct_teams t2 ON t2.id = m.team2_id
	`
	var args []any
	if gameweek > 0 {
		query += ` WHERE m.gameweek = ?`
		args = append(args, gameweek)
	}
	query += ` ORDER BY m.gameweek ASC, m.scheduled_at ASC, m.id ASC`

	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	matches := []MatchView{}
	byID := map[string]int{}
	for rows.Next() {
		var mv MatchView
		var isComp int
		var mapsJSON string
		if err := rows.Scan(
			&mv.ID, &mv.VLRURL, &mv.Gameweek, &mv.ScheduledAt, &mv.SeriesLabel,
			&mv.Team1.ID, &mv.Team1.Name, &mv.Team1.ShortName,
			&mv.Team2.ID, &mv.Team2.Name, &mv.Team2.ShortName,
			&mv.Team1Score, &mv.Team2Score, &isComp, &mapsJSON,
		); err != nil {
			return nil, err
		}
		mv.IsComplete = isComp != 0
		_ = json.Unmarshal([]byte(mapsJSON), &mv.Maps)
		if mv.Maps == nil {
			mv.Maps = []scoring.MapScore{}
		}
		mv.Scores = []MatchPlayerScoreDetail{}
		byID[mv.ID] = len(matches)
		matches = append(matches, mv)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	sRows, err := s.db.QueryContext(ctx, `
		SELECT pmp.match_id, pmp.player_id, p.name, t.short_name, p.role,
		       pmp.kill_points, pmp.map_points, pmp.bonus_points, pmp.total_points,
		       pmp.rating, pmp.rating_rank, pmp.stand_in_name
		FROM player_match_points pmp
		JOIN vct_players p ON p.id = pmp.player_id
		JOIN vct_teams t ON t.id = p.team_id
		ORDER BY pmp.total_points DESC, pmp.rating DESC
	`)
	if err != nil {
		return nil, err
	}
	defer sRows.Close()

	for sRows.Next() {
		var mid string
		var d MatchPlayerScoreDetail
		if err := sRows.Scan(&mid, &d.PlayerID, &d.PlayerName, &d.TeamShort, &d.Role, &d.KillPoints, &d.MapPoints, &d.BonusPoints, &d.TotalPoints, &d.Rating, &d.RatingRank, &d.StandInName); err != nil {
			return nil, err
		}
		if idx, ok := byID[mid]; ok {
			matches[idx].Scores = append(matches[idx].Scores, d)
		}
	}
	return matches, sRows.Err()
}

func NormalizeHandleID(handle string) (id string, clean string, err error) {
	clean = strings.TrimSpace(handle)
	if !reValidHandle.MatchString(clean) {
		return "", "", ErrInvalidHandle
	}
	id = strings.ToLower(clean)
	return id, clean, nil
}

// JoinManager creates or retrieves a handle-only manager (no SSO/password).
func (s *Store) JoinManager(ctx context.Context, handle, teamName string) (*Manager, error) {
	id, cleanHandle, err := NormalizeHandleID(handle)
	if err != nil {
		return nil, err
	}
	cleanTeam := strings.TrimSpace(teamName)
	if len(cleanTeam) > 32 {
		cleanTeam = cleanTeam[:32]
	}

	st, err := s.GetEventState(ctx)
	if err != nil {
		return nil, err
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	var m Manager
	err = tx.QueryRowContext(ctx, `SELECT id, handle, team_name, first_gameweek, created_at FROM managers WHERE id = ?`, id).
		Scan(&m.ID, &m.Handle, &m.TeamName, &m.FirstGameweek, &m.CreatedAt)
	now := time.Now().Unix()

	if errors.Is(err, sql.ErrNoRows) {
		if cleanTeam == "" {
			cleanTeam = cleanHandle + "'s Squad"
		}
		m = Manager{
			ID:            id,
			Handle:        cleanHandle,
			TeamName:      cleanTeam,
			FirstGameweek: st.CurrentGameweek,
			CreatedAt:     now,
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO managers (id, handle, team_name, first_gameweek, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?)
		`, m.ID, m.Handle, m.TeamName, m.FirstGameweek, m.CreatedAt, now); err != nil {
			return nil, err
		}
	} else if err != nil {
		return nil, err
	} else if cleanTeam != "" && cleanTeam != m.TeamName {
		m.TeamName = cleanTeam
		if _, err := tx.ExecContext(ctx, `UPDATE managers SET team_name = ?, updated_at = ? WHERE id = ?`, m.TeamName, now, m.ID); err != nil {
			return nil, err
		}
	}

	if err := recomputeSnapshotsTx(ctx, tx); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return &m, nil
}

func (s *Store) ListManagers(ctx context.Context) ([]Manager, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, handle, team_name, first_gameweek, created_at FROM managers ORDER BY created_at ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Manager{}
	for rows.Next() {
		var m Manager
		if err := rows.Scan(&m.ID, &m.Handle, &m.TeamName, &m.FirstGameweek, &m.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// SaveRoster validates and persists a manager's 6-player squad for the current gameweek,
// then atomically recalculates and persists all leaderboard rankings.
func (s *Store) SaveRoster(ctx context.Context, handleOrID, teamName string, slots []scoring.RosterSlot) (*ManagerRosterView, []string, error) {
	id, _, err := NormalizeHandleID(handleOrID)
	if err != nil {
		return nil, []string{err.Error()}, nil
	}

	st, err := s.GetEventState(ctx)
	if err != nil {
		return nil, nil, err
	}
	if st.IsLocked {
		return nil, []string{fmt.Sprintf("Gameweek %d is locked while matches are in progress.", st.CurrentGameweek)}, ErrGameweekLock
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, nil, err
	}
	defer tx.Rollback()

	var m Manager
	err = tx.QueryRowContext(ctx, `SELECT id, handle, team_name, first_gameweek, created_at FROM managers WHERE id = ?`, id).
		Scan(&m.ID, &m.Handle, &m.TeamName, &m.FirstGameweek, &m.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil, ErrNotFound
	}
	if err != nil {
		return nil, nil, err
	}

	cleanTeam := strings.TrimSpace(teamName)
	if cleanTeam != "" {
		if len(cleanTeam) > 32 {
			cleanTeam = cleanTeam[:32]
		}
		m.TeamName = cleanTeam
		if _, err := tx.ExecContext(ctx, `UPDATE managers SET team_name = ?, updated_at = ? WHERE id = ?`, m.TeamName, time.Now().Unix(), m.ID); err != nil {
			return nil, nil, err
		}
	}

	catalog, err := loadCatalogTx(ctx, tx)
	if err != nil {
		return nil, nil, err
	}
	baseline, err := loadBaselineTx(ctx, tx, m.ID, st.CurrentGameweek)
	if err != nil {
		return nil, nil, err
	}
	enforceTransfers := st.CurrentGameweek > m.FirstGameweek && len(baseline) > 0

	_, _, valErrs := scoring.ValidateRoster(st.Rules, slots, catalog, baseline, enforceTransfers)
	if len(valErrs) > 0 {
		return nil, valErrs, nil
	}

	if _, err := tx.ExecContext(ctx, `DELETE FROM manager_rosters WHERE manager_id = ? AND gameweek = ?`, m.ID, st.CurrentGameweek); err != nil {
		return nil, nil, err
	}
	for _, sl := range slots {
		igl := 0
		if sl.IsIGL {
			igl = 1
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO manager_rosters (manager_id, gameweek, player_id, slot_type, is_igl)
			VALUES (?, ?, ?, ?, ?)
		`, m.ID, st.CurrentGameweek, sl.PlayerID, strings.ToLower(sl.SlotType), igl); err != nil {
			return nil, nil, err
		}
	}

	if err := recomputeSnapshotsTx(ctx, tx); err != nil {
		return nil, nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, nil, err
	}

	view, err := s.GetManagerRoster(ctx, m.ID, st.CurrentGameweek)
	return view, nil, err
}

func (s *Store) GetManagerRoster(ctx context.Context, handleOrID string, gameweek int) (*ManagerRosterView, error) {
	id, _, err := NormalizeHandleID(handleOrID)
	if err != nil {
		return nil, ErrNotFound
	}
	st, err := s.GetEventState(ctx)
	if err != nil {
		return nil, err
	}
	if gameweek <= 0 {
		gameweek = st.CurrentGameweek
	}

	var m Manager
	err = s.db.QueryRowContext(ctx, `SELECT id, handle, team_name, first_gameweek, created_at FROM managers WHERE id = ?`, id).
		Scan(&m.ID, &m.Handle, &m.TeamName, &m.FirstGameweek, &m.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}

	gwPts, err := s.loadPlayerGWPoints(ctx, gameweek, st.Rules.MaxGamesCountedPerGW)
	if err != nil {
		return nil, err
	}

	rows, err := s.db.QueryContext(ctx, `
		SELECT r.player_id, p.name, p.team_id, t.short_name, p.role, p.price, r.slot_type, r.is_igl
		FROM manager_rosters r
		JOIN vct_players p ON p.id = r.player_id
		JOIN vct_teams t ON t.id = p.team_id
		WHERE r.manager_id = ? AND r.gameweek = ?
		ORDER BY CASE r.slot_type
			WHEN 'duelist' THEN 1
			WHEN 'initiator' THEN 2
			WHEN 'controller' THEN 3
			WHEN 'sentinel' THEN 4
			ELSE 5 END, p.price DESC
	`, m.ID, gameweek)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	slots := []RosterSlotView{}
	totalCost := 0.0
	gwTotal := 0
	for rows.Next() {
		var sv RosterSlotView
		var igl int
		if err := rows.Scan(&sv.PlayerID, &sv.PlayerName, &sv.TeamID, &sv.TeamShort, &sv.Role, &sv.Price, &sv.SlotType, &igl); err != nil {
			return nil, err
		}
		sv.IsIGL = igl != 0
		sv.BasePoints = gwPts[sv.PlayerID]
		sv.Points = sv.BasePoints
		if sv.IsIGL {
			sv.Points *= 2
		}
		totalCost += sv.Price
		gwTotal += sv.Points
		slots = append(slots, sv)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	totalCost = math.Round(totalCost*10) / 10

	bRows, err := s.db.QueryContext(ctx, `SELECT player_id FROM roster_baselines WHERE manager_id = ? AND gameweek = ?`, m.ID, gameweek)
	if err != nil {
		return nil, err
	}
	defer bRows.Close()
	baselineIDs := []string{}
	baselineSet := map[string]bool{}
	for bRows.Next() {
		var pid string
		if err := bRows.Scan(&pid); err != nil {
			return nil, err
		}
		baselineIDs = append(baselineIDs, pid)
		baselineSet[pid] = true
	}

	transfersUsed := 0
	if len(baselineSet) > 0 {
		for _, sl := range slots {
			if !baselineSet[sl.PlayerID] {
				transfersUsed++
			}
		}
	}

	var cumTotal int
	_ = s.db.QueryRowContext(ctx, `SELECT total_points FROM leaderboard_snapshots WHERE manager_id = ? AND gameweek = ?`, m.ID, gameweek).Scan(&cumTotal)

	return &ManagerRosterView{
		Manager:          m,
		Gameweek:         gameweek,
		Slots:            slots,
		BaselineIDs:      baselineIDs,
		TotalCost:        totalCost,
		RemainingBudget:  math.Round((st.Rules.MaxBudget-totalCost)*10) / 10,
		TransfersUsed:    transfersUsed,
		TransfersAllowed: st.Rules.TransfersPerGameweek,
		UnlimitedXfers:   gameweek <= m.FirstGameweek || len(baselineSet) == 0,
		GWPoints:         gwTotal,
		TotalPoints:      cumTotal,
	}, nil
}

func (s *Store) GetLeaderboard(ctx context.Context, gameweek int) ([]LeaderboardEntry, int, error) {
	st, err := s.GetEventState(ctx)
	if err != nil {
		return nil, 0, err
	}
	gw := gameweek
	if gw <= 0 {
		gw = st.CurrentGameweek
	}

	orderCol := "ls.total_points DESC, ls.gw_points DESC"
	if gameweek > 0 {
		orderCol = "ls.gw_points DESC, ls.total_points DESC"
	}

	rows, err := s.db.QueryContext(ctx, fmt.Sprintf(`
		SELECT ls.rank, ls.prev_rank, m.id, m.handle, m.team_name,
		       ls.igl_player_id, COALESCE(p.name, ''),
		       ls.gw_points, ls.total_points,
		       (SELECT COUNT(*) FROM manager_rosters r WHERE r.manager_id = m.id AND r.gameweek = ls.gameweek) AS slot_cnt
		FROM leaderboard_snapshots ls
		JOIN managers m ON m.id = ls.manager_id
		LEFT JOIN vct_players p ON p.id = ls.igl_player_id
		WHERE ls.gameweek = ?
		ORDER BY %s, m.created_at ASC
	`, orderCol), gw)
	if err != nil {
		return nil, gw, err
	}
	defer rows.Close()

	entries := []LeaderboardEntry{}
	pos := 0
	for rows.Next() {
		var e LeaderboardEntry
		var slotCnt int
		if err := rows.Scan(&e.Rank, &e.PrevRank, &e.ManagerID, &e.Handle, &e.TeamName, &e.IGLPlayerID, &e.IGLPlayerName, &e.GWPoints, &e.TotalPoints, &slotCnt); err != nil {
			return nil, gw, err
		}
		pos++
		if gameweek > 0 {
			e.Rank = pos
		}
		if e.PrevRank > 0 {
			e.RankDelta = e.PrevRank - e.Rank
		}
		e.HasSquad = slotCnt == st.Rules.MaxPlayersInTeam
		entries = append(entries, e)
	}
	return entries, gw, rows.Err()
}

func (s *Store) SetLock(ctx context.Context, locked bool) (*EventState, error) {
	v := 0
	if locked {
		v = 1
	}
	if _, err := s.db.ExecContext(ctx, `UPDATE event_state SET is_locked = ?, updated_at = ? WHERE id = 1`, v, time.Now().Unix()); err != nil {
		return nil, err
	}
	return s.GetEventState(ctx)
}

func (s *Store) AdvanceGameweek(ctx context.Context) (*EventState, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	var curGW, totalGWs int
	if err := tx.QueryRowContext(ctx, `SELECT current_gameweek, total_gameweeks FROM event_state WHERE id = 1`).Scan(&curGW, &totalGWs); err != nil {
		return nil, err
	}
	nextGW := curGW + 1
	if nextGW > totalGWs {
		totalGWs = nextGW
	}

	if _, err := tx.ExecContext(ctx, `
		INSERT OR IGNORE INTO manager_rosters (manager_id, gameweek, player_id, slot_type, is_igl)
		SELECT manager_id, ?, player_id, slot_type, is_igl
		FROM manager_rosters WHERE gameweek = ?
	`, nextGW, curGW); err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `
		INSERT OR IGNORE INTO roster_baselines (manager_id, gameweek, player_id)
		SELECT manager_id, ?, player_id
		FROM manager_rosters WHERE gameweek = ?
	`, nextGW, curGW); err != nil {
		return nil, err
	}

	if _, err := tx.ExecContext(ctx, `
		UPDATE event_state SET current_gameweek = ?, total_gameweeks = ?, is_locked = 0, updated_at = ? WHERE id = 1
	`, nextGW, totalGWs, time.Now().Unix()); err != nil {
		return nil, err
	}

	if err := recomputeSnapshotsTx(ctx, tx); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return s.GetEventState(ctx)
}

// SyncVLRMatch scrapes a VCT Americas match directly from VLR.gg, scores it with the verified VFL algorithm,
// persists the match + player breakdowns, and refreshes all persisted leaderboard snapshots.
func (s *Store) SyncVLRMatch(ctx context.Context, rawURL string, gameweek int) (*MatchView, error) {
	scraped, err := vlr.FetchMatch(ctx, nil, rawURL)
	if err != nil {
		return nil, err
	}
	return s.IngestScrapedMatch(ctx, scraped, gameweek)
}

func (s *Store) IngestScrapedMatch(ctx context.Context, scraped *vlr.ScrapedMatch, gameweek int) (*MatchView, error) {
	st, err := s.GetEventState(ctx)
	if err != nil {
		return nil, err
	}
	if gameweek <= 0 {
		gameweek = st.CurrentGameweek
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	teams, err := loadTeamsTx(ctx, tx)
	if err != nil {
		return nil, err
	}
	teamPlayers, rostered, err := loadTeamPlayersTx(ctx, tx)
	if err != nil {
		return nil, err
	}

	resolveTeam := func(name, tag string, side string) (string, string) {
		counts := map[string]int{}
		for _, ps := range scraped.PlayerStats {
			if ps.TeamID != side {
				continue
			}
			for tid, pids := range teamPlayers {
				for _, pid := range pids {
					if pid == ps.PlayerID {
						counts[tid]++
					}
				}
			}
		}
		bestTID, bestCnt := "", 0
		for tid, c := range counts {
			if c > bestCnt {
				bestTID, bestCnt = tid, c
			}
		}
		if bestTID != "" {
			for _, t := range teams {
				if t.ID == bestTID {
					return t.ID, t.Name
				}
			}
		}
		for _, t := range teams {
			if strings.EqualFold(t.ShortName, tag) || strings.EqualFold(t.Name, name) {
				return t.ID, t.Name
			}
		}
		return "", ""
	}

	t1ID, t1Name := resolveTeam(scraped.Team1Name, scraped.Team1Tag, "team1")
	t2ID, t2Name := resolveTeam(scraped.Team2Name, scraped.Team2Tag, "team2")
	if t1ID == "" || t2ID == "" {
		return nil, fmt.Errorf("match teams (%s vs %s) are not in this VCT Americas event (Americas-only league)", scraped.Team1Name, scraped.Team2Name)
	}

	remapped := make([]scoring.PlayerMatchInput, len(scraped.PlayerStats))
	for i, ps := range scraped.PlayerStats {
		psCopy := ps
		if ps.TeamID == "team1" {
			psCopy.TeamID = t1ID
		} else {
			psCopy.TeamID = t2ID
		}
		remapped[i] = psCopy
	}

	matchID := "vlr-" + scraped.VLRMatchID
	var existingID string
	if err := tx.QueryRowContext(ctx, `SELECT id FROM matches WHERE vlr_url = ? OR id = ? LIMIT 1`, scraped.VLRURL, matchID).Scan(&existingID); err == nil && existingID != "" {
		matchID = existingID
	}

	m := seed.Match{
		ID:          matchID,
		VLRURL:      scraped.VLRURL,
		Gameweek:    gameweek,
		ScheduledAt: time.Now().Unix(),
		Team1ID:     t1ID,
		Team2ID:     t2ID,
		Team1Name:   t1Name,
		Team2Name:   t2Name,
		IsComplete:  true,
		Team1Score:  scraped.Team1Score,
		Team2Score:  scraped.Team2Score,
		Maps:        scraped.Maps,
		PlayerStats: remapped,
	}

	if err := upsertAndScoreMatchTx(ctx, tx, m, teamPlayers, rostered); err != nil {
		return nil, err
	}
	if gameweek > st.TotalGameweeks {
		if _, err := tx.ExecContext(ctx, `UPDATE event_state SET total_gameweeks = ?, updated_at = ? WHERE id = 1`, gameweek, time.Now().Unix()); err != nil {
			return nil, err
		}
	}
	if err := recomputeSnapshotsTx(ctx, tx); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}

	all, err := s.ListMatches(ctx, gameweek)
	if err != nil {
		return nil, err
	}
	for i := range all {
		if all[i].ID == matchID {
			return &all[i], nil
		}
	}
	return nil, ErrNotFound
}

func (s *Store) RecomputeAllScores(ctx context.Context) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	teamPlayers, rostered, err := loadTeamPlayersTx(ctx, tx)
	if err != nil {
		return err
	}

	rows, err := tx.QueryContext(ctx, `
		SELECT id, vlr_url, gameweek, scheduled_at, series_label, team1_id, team2_id, team1_name, team2_name, team1_score, team2_score, is_complete, maps_json, raw_stats_json
		FROM matches
	`)
	if err != nil {
		return err
	}
	var all []seed.Match
	for rows.Next() {
		var m seed.Match
		var isComp int
		var mapsJSON, statsJSON string
		if err := rows.Scan(&m.ID, &m.VLRURL, &m.Gameweek, &m.ScheduledAt, &m.SeriesLabel, &m.Team1ID, &m.Team2ID, &m.Team1Name, &m.Team2Name, &m.Team1Score, &m.Team2Score, &isComp, &mapsJSON, &statsJSON); err != nil {
			rows.Close()
			return err
		}
		m.IsComplete = isComp != 0
		_ = json.Unmarshal([]byte(mapsJSON), &m.Maps)
		_ = json.Unmarshal([]byte(statsJSON), &m.PlayerStats)
		all = append(all, m)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}

	for _, m := range all {
		if err := upsertAndScoreMatchTx(ctx, tx, m, teamPlayers, rostered); err != nil {
			return err
		}
	}
	if err := recomputeSnapshotsTx(ctx, tx); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Store) loadPlayerGWPoints(ctx context.Context, gameweek, maxGames int) (map[string]int, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT player_id, total_points FROM player_match_points WHERE gameweek = ?`, gameweek)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	buckets := map[string][]int{}
	for rows.Next() {
		var pid string
		var pts int
		if err := rows.Scan(&pid, &pts); err != nil {
			return nil, err
		}
		buckets[pid] = append(buckets[pid], pts)
	}
	out := make(map[string]int, len(buckets))
	for pid, vals := range buckets {
		out[pid] = scoring.CapGameweekScores(vals, maxGames)
	}
	return out, rows.Err()
}

func loadCatalogTx(ctx context.Context, tx *sql.Tx) (map[string]scoring.PlayerMeta, error) {
	rows, err := tx.QueryContext(ctx, `SELECT id, name, team_id, role, price FROM vct_players`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	cat := map[string]scoring.PlayerMeta{}
	for rows.Next() {
		var p scoring.PlayerMeta
		if err := rows.Scan(&p.ID, &p.Name, &p.TeamID, &p.Role, &p.Price); err != nil {
			return nil, err
		}
		cat[p.ID] = p
	}
	return cat, rows.Err()
}

func loadBaselineTx(ctx context.Context, tx *sql.Tx, managerID string, gameweek int) (map[string]bool, error) {
	rows, err := tx.QueryContext(ctx, `SELECT player_id FROM roster_baselines WHERE manager_id = ? AND gameweek = ?`, managerID, gameweek)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]bool{}
	for rows.Next() {
		var pid string
		if err := rows.Scan(&pid); err != nil {
			return nil, err
		}
		out[pid] = true
	}
	return out, rows.Err()
}

func loadTeamsTx(ctx context.Context, tx *sql.Tx) ([]Team, error) {
	rows, err := tx.QueryContext(ctx, `SELECT id, name, short_name FROM vct_teams`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Team
	for rows.Next() {
		var t Team
		if err := rows.Scan(&t.ID, &t.Name, &t.ShortName); err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

func loadTeamPlayersTx(ctx context.Context, tx *sql.Tx) (map[string][]string, map[string]bool, error) {
	rows, err := tx.QueryContext(ctx, `SELECT id, team_id FROM vct_players`)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	tp := map[string][]string{}
	rostered := map[string]bool{}
	for rows.Next() {
		var pid, tid string
		if err := rows.Scan(&pid, &tid); err != nil {
			return nil, nil, err
		}
		tp[tid] = append(tp[tid], pid)
		rostered[pid] = true
	}
	return tp, rostered, rows.Err()
}

func recomputeSnapshotsTx(ctx context.Context, tx *sql.Tx) error {
	var curGW int
	var rulesJSON string
	if err := tx.QueryRowContext(ctx, `SELECT current_gameweek, rules_json FROM event_state WHERE id = 1`).Scan(&curGW, &rulesJSON); err != nil {
		return err
	}
	var rules scoring.EventRules
	if err := json.Unmarshal([]byte(rulesJSON), &rules); err != nil {
		return err
	}

	mRows, err := tx.QueryContext(ctx, `SELECT id, created_at FROM managers ORDER BY created_at ASC`)
	if err != nil {
		return err
	}
	type mgrInfo struct {
		id        string
		createdAt int64
	}
	var managers []mgrInfo
	for mRows.Next() {
		var mi mgrInfo
		if err := mRows.Scan(&mi.id, &mi.createdAt); err != nil {
			mRows.Close()
			return err
		}
		managers = append(managers, mi)
	}
	mRows.Close()
	if err := mRows.Err(); err != nil {
		return err
	}

	pRows, err := tx.QueryContext(ctx, `SELECT gameweek, player_id, total_points FROM player_match_points WHERE gameweek <= ?`, curGW)
	if err != nil {
		return err
	}
	rawPts := map[int]map[string][]int{}
	for pRows.Next() {
		var gw, pts int
		var pid string
		if err := pRows.Scan(&gw, &pid, &pts); err != nil {
			pRows.Close()
			return err
		}
		if rawPts[gw] == nil {
			rawPts[gw] = map[string][]int{}
		}
		rawPts[gw][pid] = append(rawPts[gw][pid], pts)
	}
	pRows.Close()

	cappedPts := map[int]map[string]int{}
	for gw, m := range rawPts {
		cappedPts[gw] = map[string]int{}
		for pid, vals := range m {
			cappedPts[gw][pid] = scoring.CapGameweekScores(vals, rules.MaxGamesCountedPerGW)
		}
	}

	rRows, err := tx.QueryContext(ctx, `SELECT manager_id, gameweek, player_id, slot_type, is_igl FROM manager_rosters WHERE gameweek <= ?`, curGW)
	if err != nil {
		return err
	}
	rosters := map[int]map[string][]scoring.RosterSlot{}
	for rRows.Next() {
		var mid, pid, slot string
		var gw, igl int
		if err := rRows.Scan(&mid, &gw, &pid, &slot, &igl); err != nil {
			rRows.Close()
			return err
		}
		if rosters[gw] == nil {
			rosters[gw] = map[string][]scoring.RosterSlot{}
		}
		rosters[gw][mid] = append(rosters[gw][mid], scoring.RosterSlot{
			PlayerID: pid,
			SlotType: slot,
			IsIGL:    igl != 0,
		})
	}
	rRows.Close()

	if _, err := tx.ExecContext(ctx, `DELETE FROM leaderboard_snapshots`); err != nil {
		return err
	}

	cumTotal := map[string]int{}
	prevRank := map[string]int{}
	now := time.Now().Unix()

	for gw := 1; gw <= curGW; gw++ {
		type row struct {
			managerID string
			createdAt int64
			gwPts     int
			totalPts  int
			iglID     string
			hasSquad  bool
		}
		var rows []row
		for _, m := range managers {
			slots := rosters[gw][m.id]
			gwScore := scoring.TeamGameweekScore(slots, cappedPts[gw])
			iglID := ""
			for _, sl := range slots {
				if sl.IsIGL {
					iglID = sl.PlayerID
					break
				}
			}
			cumTotal[m.id] += gwScore
			rows = append(rows, row{
				managerID: m.id,
				createdAt: m.createdAt,
				gwPts:     gwScore,
				totalPts:  cumTotal[m.id],
				iglID:     iglID,
				hasSquad:  len(slots) == rules.MaxPlayersInTeam,
			})
		}

		sort.Slice(rows, func(i, j int) bool {
			if rows[i].hasSquad != rows[j].hasSquad {
				return rows[i].hasSquad
			}
			if rows[i].totalPts != rows[j].totalPts {
				return rows[i].totalPts > rows[j].totalPts
			}
			if rows[i].gwPts != rows[j].gwPts {
				return rows[i].gwPts > rows[j].gwPts
			}
			return rows[i].createdAt < rows[j].createdAt
		})

		nextPrev := map[string]int{}
		for idx, r := range rows {
			rank := idx + 1
			pr := prevRank[r.managerID]
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO leaderboard_snapshots (manager_id, gameweek, gw_points, total_points, rank, prev_rank, igl_player_id, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			`, r.managerID, gw, r.gwPts, r.totalPts, rank, pr, r.iglID, now); err != nil {
				return err
			}
			nextPrev[r.managerID] = rank
		}
		prevRank = nextPrev
	}
	return nil
}
