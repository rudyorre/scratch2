package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/rudyorre/scratch2/snippets/vfl-americas/internal/api"
	"github.com/rudyorre/scratch2/snippets/vfl-americas/internal/store"
	"github.com/rudyorre/scratch2/snippets/vfl-americas/internal/ui"
)

func defaultDBPath() string {
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		return filepath.Join(home, ".local", "share", "vfl-americas", "vfl.db")
	}
	return "./vfl.db"
}

func main() {
	if len(os.Args) > 1 && !flagLike(os.Args[1]) {
		switch os.Args[1] {
		case "serve":
			runServe(os.Args[2:])
		case "sync-vlr":
			runSyncVLR(os.Args[2:])
		case "rescore":
			runRescore(os.Args[2:])
		default:
			fmt.Fprintf(os.Stderr, "usage: vfl-americas [serve|sync-vlr|rescore] [flags]\n")
			os.Exit(2)
		}
		return
	}
	runServe(os.Args[1:])
}

func flagLike(s string) bool {
	return len(s) > 0 && s[0] == '-'
}

func runServe(args []string) {
	fs := flag.NewFlagSet("serve", flag.ExitOnError)
	addr := fs.String("addr", "127.0.0.1:8084", "HTTP listen address")
	dbPath := fs.String("db", defaultDBPath(), "SQLite database path")
	_ = fs.Parse(args)

	st, err := store.Open(*dbPath)
	if err != nil {
		log.Fatalf("open store %s: %v", *dbPath, err)
	}
	defer st.Close()

	srv := &http.Server{
		Addr:              *addr,
		Handler:           api.New(st, ui.Handler()),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	go func() {
		log.Printf("vfl-americas listening on http://%s (db=%s)", *addr, *dbPath)
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("listen: %v", err)
		}
	}()

	<-ctx.Done()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutdownCtx)
}

func runSyncVLR(args []string) {
	fs := flag.NewFlagSet("sync-vlr", flag.ExitOnError)
	dbPath := fs.String("db", defaultDBPath(), "SQLite database path")
	gw := fs.Int("gw", 0, "Gameweek number (0 = current)")
	_ = fs.Parse(args)
	if fs.NArg() < 1 {
		log.Fatalf("usage: vfl-americas sync-vlr [-db path] [-gw N] <vlr-match-url>")
	}
	st, err := store.Open(*dbPath)
	if err != nil {
		log.Fatalf("open store: %v", err)
	}
	defer st.Close()
	mv, err := st.SyncVLRMatch(context.Background(), fs.Arg(0), *gw)
	if err != nil {
		log.Fatalf("sync vlr match: %v", err)
	}
	fmt.Printf("Synced GW%d %s %d-%d %s (%d players scored)\n",
		mv.Gameweek, mv.Team1.ShortName, mv.Team1Score, mv.Team2Score, mv.Team2.ShortName, len(mv.Scores))
}

func runRescore(args []string) {
	fs := flag.NewFlagSet("rescore", flag.ExitOnError)
	dbPath := fs.String("db", defaultDBPath(), "SQLite database path")
	_ = fs.Parse(args)
	st, err := store.Open(*dbPath)
	if err != nil {
		log.Fatalf("open store: %v", err)
	}
	defer st.Close()
	if err := st.RecomputeAllScores(context.Background()); err != nil {
		log.Fatalf("rescore: %v", err)
	}
	fmt.Println("Rescored all matches and refreshed persisted leaderboard snapshots.")
}
