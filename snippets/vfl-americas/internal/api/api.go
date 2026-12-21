package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/rudyorre/scratch2/snippets/vfl-americas/internal/scoring"
	"github.com/rudyorre/scratch2/snippets/vfl-americas/internal/store"
)

type Server struct {
	store *store.Store
	mux   *http.ServeMux
}

func New(st *store.Store, uiHandler http.Handler) *Server {
	s := &Server{
		store: st,
		mux:   http.NewServeMux(),
	}
	s.routes(uiHandler)
	return s
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mux.ServeHTTP(w, r)
}

func (s *Server) routes(uiHandler http.Handler) {
	s.mux.HandleFunc("GET /api/health", s.handleHealth)
	s.mux.HandleFunc("GET /api/bootstrap", s.handleBootstrap)
	s.mux.HandleFunc("GET /api/event", s.handleEvent)
	s.mux.HandleFunc("GET /api/players", s.handlePlayers)
	s.mux.HandleFunc("GET /api/matches", s.handleMatches)
	s.mux.HandleFunc("GET /api/leaderboard", s.handleLeaderboard)
	s.mux.HandleFunc("GET /api/managers", s.handleListManagers)
	s.mux.HandleFunc("POST /api/managers/join", s.handleJoinManager)
	s.mux.HandleFunc("GET /api/managers/{id}/roster", s.handleGetRoster)
	s.mux.HandleFunc("PUT /api/managers/{id}/roster", s.handleSaveRoster)
	s.mux.HandleFunc("POST /api/admin/lock", s.handleSetLock)
	s.mux.HandleFunc("POST /api/admin/advance-gw", s.handleAdvanceGW)
	s.mux.HandleFunc("POST /api/admin/sync-vlr", s.handleSyncVLR)
	s.mux.HandleFunc("POST /api/admin/sync-event", s.handleSyncEvent)
	s.mux.HandleFunc("POST /api/admin/rescore", s.handleRescore)

	if uiHandler != nil {
		s.mux.Handle("/", uiHandler)
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]any{"error": msg})
}

func decodeJSON(r *http.Request, dst any) error {
	dec := json.NewDecoder(http.MaxBytesReader(nil, r.Body, 1<<20))
	return dec.Decode(dst)
}

func parseGWQuery(r *http.Request) int {
	raw := strings.TrimSpace(r.URL.Query().Get("gw"))
	if raw == "" {
		return 0
	}
	v, err := strconv.Atoi(raw)
	if err != nil || v < 0 {
		return 0
	}
	return v
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (s *Server) handleBootstrap(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	ev, err := s.store.GetEventState(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	teams, err := s.store.ListTeams(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	players, err := s.store.ListPlayers(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	lb, gw, err := s.store.GetLeaderboard(ctx, 0)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	matches, err := s.store.ListMatches(ctx, 0)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	managers, err := s.store.ListManagers(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"event":               ev,
		"teams":               teams,
		"players":             players,
		"leaderboard":         lb,
		"leaderboardGameweek": gw,
		"matches":             matches,
		"managers":            managers,
	})
}

func (s *Server) handleEvent(w http.ResponseWriter, r *http.Request) {
	ev, err := s.store.GetEventState(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, ev)
}

func (s *Server) handlePlayers(w http.ResponseWriter, r *http.Request) {
	players, err := s.store.ListPlayers(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, players)
}

func (s *Server) handleMatches(w http.ResponseWriter, r *http.Request) {
	matches, err := s.store.ListMatches(r.Context(), parseGWQuery(r))
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, matches)
}

func (s *Server) handleLeaderboard(w http.ResponseWriter, r *http.Request) {
	entries, gw, err := s.store.GetLeaderboard(r.Context(), parseGWQuery(r))
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"gameweek": gw,
		"entries":  entries,
	})
}

func (s *Server) handleListManagers(w http.ResponseWriter, r *http.Request) {
	managers, err := s.store.ListManagers(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, managers)
}

func (s *Server) handleJoinManager(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Handle   string `json:"handle"`
		TeamName string `json:"teamName"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload")
		return
	}
	mgr, err := s.store.JoinManager(r.Context(), body.Handle, body.TeamName)
	if err != nil {
		if errors.Is(err, store.ErrInvalidHandle) {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	roster, err := s.store.GetManagerRoster(r.Context(), mgr.ID, 0)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	ev, _ := s.store.GetEventState(r.Context())
	lb, _, _ := s.store.GetLeaderboard(r.Context(), 0)
	writeJSON(w, http.StatusOK, map[string]any{
		"manager":     mgr,
		"roster":      roster,
		"event":       ev,
		"leaderboard": lb,
	})
}

func (s *Server) handleGetRoster(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	roster, err := s.store.GetManagerRoster(r.Context(), id, parseGWQuery(r))
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeError(w, http.StatusNotFound, "manager not found")
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, roster)
}

func (s *Server) handleSaveRoster(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var body struct {
		TeamName string               `json:"teamName"`
		Slots    []scoring.RosterSlot `json:"slots"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload")
		return
	}
	roster, valErrs, err := s.store.SaveRoster(r.Context(), id, body.TeamName, body.Slots)
	if err != nil {
		switch {
		case errors.Is(err, store.ErrNotFound):
			writeError(w, http.StatusNotFound, "manager not found")
		case errors.Is(err, store.ErrGameweekLock):
			writeJSON(w, http.StatusLocked, map[string]any{"error": valErrs[0], "errors": valErrs})
		default:
			writeError(w, http.StatusInternalServerError, err.Error())
		}
		return
	}
	if len(valErrs) > 0 {
		writeJSON(w, http.StatusUnprocessableEntity, map[string]any{
			"error":  valErrs[0],
			"errors": valErrs,
		})
		return
	}
	ev, _ := s.store.GetEventState(r.Context())
	lb, _, _ := s.store.GetLeaderboard(r.Context(), 0)
	writeJSON(w, http.StatusOK, map[string]any{
		"roster":      roster,
		"event":       ev,
		"leaderboard": lb,
	})
}

func (s *Server) handleSetLock(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Locked bool `json:"locked"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload")
		return
	}
	ev, err := s.store.SetLock(r.Context(), body.Locked)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, ev)
}

func (s *Server) handleAdvanceGW(w http.ResponseWriter, r *http.Request) {
	ev, err := s.store.AdvanceGameweek(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	lb, _, _ := s.store.GetLeaderboard(r.Context(), 0)
	writeJSON(w, http.StatusOK, map[string]any{
		"event":       ev,
		"leaderboard": lb,
	})
}

func (s *Server) handleSyncVLR(w http.ResponseWriter, r *http.Request) {
	var body struct {
		VLRURL   string `json:"vlrUrl"`
		Gameweek int    `json:"gameweek"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload")
		return
	}
	mv, err := s.store.SyncVLRMatch(r.Context(), body.VLRURL, body.Gameweek)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	ev, _ := s.store.GetEventState(r.Context())
	lb, _, _ := s.store.GetLeaderboard(r.Context(), 0)
	writeJSON(w, http.StatusOK, map[string]any{
		"match":       mv,
		"event":       ev,
		"leaderboard": lb,
	})
}

func (s *Server) handleSyncEvent(w http.ResponseWriter, r *http.Request) {
	var body struct {
		EventID string `json:"eventId"`
	}
	_ = decodeJSON(r, &body)
	report, err := s.store.SyncEventFromVLR(r.Context(), body.EventID)
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	ev, _ := s.store.GetEventState(r.Context())
	lb, _, _ := s.store.GetLeaderboard(r.Context(), 0)
	writeJSON(w, http.StatusOK, map[string]any{
		"report":      report,
		"event":       ev,
		"leaderboard": lb,
	})
}

func (s *Server) handleRescore(w http.ResponseWriter, r *http.Request) {
	if err := s.store.RecomputeAllScores(r.Context()); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	ev, _ := s.store.GetEventState(r.Context())
	lb, _, _ := s.store.GetLeaderboard(r.Context(), 0)
	writeJSON(w, http.StatusOK, map[string]any{
		"event":       ev,
		"leaderboard": lb,
	})
}
