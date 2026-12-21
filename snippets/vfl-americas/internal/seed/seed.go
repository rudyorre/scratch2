package seed

import (
	_ "embed"
	"encoding/json"

	"github.com/rudyorre/scratch2/snippets/vfl-americas/internal/scoring"
)

//go:embed americas_2027_kickoff.json
var rawAmericas2027 []byte

type Team struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	ShortName string `json:"shortName"`
}

type Player struct {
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

type Match struct {
	ID          string                     `json:"id"`
	VLRURL      string                     `json:"vlrUrl"`
	Gameweek    int                        `json:"gameweek"`
	ScheduledAt int64                      `json:"scheduledAt"`
	SeriesLabel string                     `json:"seriesLabel"`
	Team1ID     string                     `json:"team1Id"`
	Team2ID     string                     `json:"team2Id"`
	Team1Name   string                     `json:"team1Name"`
	Team2Name   string                     `json:"team2Name"`
	IsComplete  bool                       `json:"isComplete"`
	Team1Score  int                        `json:"team1Score"`
	Team2Score  int                        `json:"team2Score"`
	Maps        []scoring.MapScore         `json:"maps"`
	PlayerStats []scoring.PlayerMatchInput `json:"playerStats"`
}

type Dataset struct {
	VLREventID string             `json:"vlrEventId"`
	EventName  string             `json:"eventName"`
	Region     string             `json:"region"`
	Settings   scoring.EventRules `json:"settings"`
	Teams      []Team             `json:"teams"`
	Players    []Player           `json:"players"`
	Matches    []Match            `json:"matches"`
}

func LoadAmericas2027Kickoff() (*Dataset, error) {
	var ds Dataset
	if err := json.Unmarshal(rawAmericas2027, &ds); err != nil {
		return nil, err
	}
	return &ds, nil
}
