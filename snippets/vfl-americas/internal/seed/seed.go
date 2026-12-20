package seed

import (
	_ "embed"
	"encoding/json"

	"github.com/rudyorre/scratch2/snippets/vfl-americas/internal/scoring"
)

//go:embed americas_2026_stage2.json
var rawAmericas2026 []byte

type GameweekPeriod struct {
	Gameweek  int   `json:"gameweek"`
	StartTime int64 `json:"startTime"`
	EndTime   int64 `json:"endTime"`
}

type Team struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	ShortName string `json:"shortName"`
}

type Player struct {
	ID     string  `json:"id"`
	Name   string  `json:"name"`
	TeamID string  `json:"teamId"`
	Role   string  `json:"role"`
	Price  float64 `json:"price"`
}

type Match struct {
	ID          string                     `json:"id"`
	VLRURL      string                     `json:"vlrUrl"`
	Gameweek    int                        `json:"gameweek"`
	ScheduledAt int64                      `json:"scheduledAt"`
	Team1ID     string                     `json:"team1Id"`
	Team2ID     string                     `json:"team2Id"`
	IsComplete  bool                       `json:"isComplete"`
	Team1Score  int                        `json:"team1Score"`
	Team2Score  int                        `json:"team2Score"`
	Maps        []scoring.MapScore         `json:"maps"`
	PlayerStats []scoring.PlayerMatchInput `json:"playerStats"`
}

type Dataset struct {
	EventName string             `json:"eventName"`
	Region    string             `json:"region"`
	Settings  scoring.EventRules `json:"settings"`
	Gameweeks []GameweekPeriod   `json:"gameweeks"`
	Teams     []Team             `json:"teams"`
	Players   []Player           `json:"players"`
	Matches   []Match            `json:"matches"`
}

func LoadAmericas2026() (*Dataset, error) {
	var ds Dataset
	if err := json.Unmarshal(rawAmericas2026, &ds); err != nil {
		return nil, err
	}
	return &ds, nil
}
