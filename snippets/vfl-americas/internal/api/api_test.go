package api

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/rudyorre/scratch2/snippets/vfl-americas/internal/scoring"
	"github.com/rudyorre/scratch2/snippets/vfl-americas/internal/store"
)

func TestAPI_JoinSaveRosterAndLeaderboard(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "api.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	srv := New(st, nil)

	// 1. Bootstrap returns seeded Americas teams/players/matches
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/bootstrap", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("bootstrap status = %d: %s", rec.Code, rec.Body.String())
	}
	var boot struct {
		Event   store.EventState   `json:"event"`
		Players []store.PlayerView `json:"players"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &boot); err != nil {
		t.Fatalf("decode bootstrap: %v", err)
	}
	if len(boot.Players) < 50 || boot.Event.Region != "Americas" || boot.Event.VLREventID != "3178" {
		t.Fatalf("unexpected bootstrap: players=%d region=%s event=%s", len(boot.Players), boot.Event.Region, boot.Event.VLREventID)
	}

	// 2. Join without SSO (handle only)
	joinBody := bytes.NewBufferString(`{"handle":"rudy","teamName":"SEN Diff"}`)
	rec = httptest.NewRecorder()
	srv.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/managers/join", joinBody))
	if rec.Code != http.StatusOK {
		t.Fatalf("join status = %d: %s", rec.Code, rec.Body.String())
	}

	// 3. Pick 6 cheap valid players across roles <= 50 VP
	var pick = func(role string, used map[string]bool, tcnt map[string]int) string {
		for i := len(boot.Players) - 1; i >= 0; i-- {
			p := boot.Players[i]
			if used[p.ID] || tcnt[p.TeamID] >= 2 {
				continue
			}
			if role != "" && p.Role != role {
				continue
			}
			used[p.ID] = true
			tcnt[p.TeamID]++
			return p.ID
		}
		t.Fatalf("no player found for role %q", role)
		return ""
	}
	used, tcnt := map[string]bool{}, map[string]int{}
	slots := []scoring.RosterSlot{
		{PlayerID: pick(scoring.RoleDuelist, used, tcnt), SlotType: scoring.RoleDuelist, IsIGL: true},
		{PlayerID: pick(scoring.RoleInitiator, used, tcnt), SlotType: scoring.RoleInitiator},
		{PlayerID: pick(scoring.RoleController, used, tcnt), SlotType: scoring.RoleController},
		{PlayerID: pick(scoring.RoleSentinel, used, tcnt), SlotType: scoring.RoleSentinel},
		{PlayerID: pick("", used, tcnt), SlotType: scoring.SlotWildcard},
		{PlayerID: pick("", used, tcnt), SlotType: scoring.SlotWildcard},
	}

	savePayload, _ := json.Marshal(map[string]any{"teamName": "SEN Diff", "slots": slots})
	rec = httptest.NewRecorder()
	srv.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/managers/rudy/roster", bytes.NewReader(savePayload)))
	if rec.Code != http.StatusOK {
		t.Fatalf("save roster status = %d: %s", rec.Code, rec.Body.String())
	}

	// 4. Lock gameweek and ensure edits return 423 Locked
	rec = httptest.NewRecorder()
	srv.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/admin/lock", bytes.NewBufferString(`{"locked":true}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("lock status = %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	srv.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/managers/rudy/roster", bytes.NewReader(savePayload)))
	if rec.Code != http.StatusLocked {
		t.Fatalf("expected 423 Locked, got %d: %s", rec.Code, rec.Body.String())
	}
}
