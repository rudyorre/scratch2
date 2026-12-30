package main

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/rudyorre/offsidian/internal/api"
	"github.com/rudyorre/offsidian/internal/auth"
	"github.com/rudyorre/offsidian/internal/git"
	"github.com/rudyorre/offsidian/internal/index"
	"github.com/rudyorre/offsidian/internal/ui"
	"github.com/rudyorre/offsidian/internal/vault"
)

func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}

	switch os.Args[1] {
	case "serve":
		if err := runServe(os.Args[2:]); err != nil {
			fmt.Fprintf(os.Stderr, "offsidian serve: %v\n", err)
			os.Exit(1)
		}
	case "hash-pin":
		if err := runHashPIN(os.Args[2:]); err != nil {
			fmt.Fprintf(os.Stderr, "offsidian hash-pin: %v\n", err)
			os.Exit(1)
		}
	case "-h", "--help", "help":
		usage()
	default:
		fmt.Fprintf(os.Stderr, "unknown subcommand %q\n\n", os.Args[1])
		usage()
		os.Exit(2)
	}
}

func usage() {
	fmt.Fprintln(os.Stderr, `offsidian - minimal Obsidian-compatible vault server and web editor

Usage:
  offsidian serve [flags]
  offsidian hash-pin [pin]

Run "offsidian serve -h" for server flags and OFFSIDIAN_* environment variables.`)
}

func runServe(args []string) error {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)

	addr := fs.String("addr", envStr("OFFSIDIAN_ADDR", "127.0.0.1:8087"), "listen address (env: OFFSIDIAN_ADDR)")
	vaultDir := fs.String("vault", envStr("OFFSIDIAN_VAULT", ""), "path to Obsidian vault directory (required; env: OFFSIDIAN_VAULT)")
	allowedEmails := fs.String("allowed-emails", envStr("OFFSIDIAN_ALLOWED_EMAILS", "rudyorre@gmail.com"), "comma-separated allowlisted emails (env: OFFSIDIAN_ALLOWED_EMAILS)")

	googleClientID := fs.String("google-client-id", envStr("OFFSIDIAN_GOOGLE_CLIENT_ID", ""), "Google OAuth client ID (env: OFFSIDIAN_GOOGLE_CLIENT_ID)")
	googleClientSecret := fs.String("google-client-secret", envStr("OFFSIDIAN_GOOGLE_CLIENT_SECRET", ""), "Google OAuth client secret (env: OFFSIDIAN_GOOGLE_CLIENT_SECRET)")
	googleRedirectURL := fs.String("google-redirect-url", envStr("OFFSIDIAN_GOOGLE_REDIRECT_URL", ""), "Google OAuth redirect URL (env: OFFSIDIAN_GOOGLE_REDIRECT_URL)")
	publicURL := fs.String("public-url", envStr("OFFSIDIAN_PUBLIC_URL", ""), "public base URL used to derive OAuth redirect URL (env: OFFSIDIAN_PUBLIC_URL)")

	cfTeamDomain := fs.String("cf-access-team-domain", envStr("OFFSIDIAN_CF_ACCESS_TEAM_DOMAIN", ""), "Cloudflare Access team domain (env: OFFSIDIAN_CF_ACCESS_TEAM_DOMAIN)")
	cfAud := fs.String("cf-access-aud", envStr("OFFSIDIAN_CF_ACCESS_AUD", ""), "Cloudflare Access application AUD tag (env: OFFSIDIAN_CF_ACCESS_AUD)")

	pinHash := fs.String("pin-hash", envStr("OFFSIDIAN_PIN_HASH", ""), "scrypt PIN hash from `offsidian hash-pin` (env: OFFSIDIAN_PIN_HASH)")
	pinPlain := fs.String("pin", envStr("OFFSIDIAN_PIN", ""), "dev-only plaintext PIN hashed in memory (env: OFFSIDIAN_PIN)")
	sessionSecret := fs.String("session-secret", envStr("OFFSIDIAN_SESSION_SECRET", ""), "HMAC session signing secret (env: OFFSIDIAN_SESSION_SECRET)")

	trustProxy := fs.Bool("trust-proxy", envBool("OFFSIDIAN_TRUST_PROXY", false), "trust X-Forwarded-* / CF-Connecting-IP headers from reverse proxy (env: OFFSIDIAN_TRUST_PROXY)")
	insecureNoAuth := fs.Bool("insecure-no-auth", envBool("OFFSIDIAN_INSECURE_NO_AUTH", false), "explicitly allow running without auth (dev/loopback/tailnet only; env: OFFSIDIAN_INSECURE_NO_AUTH)")

	if err := fs.Parse(args); err != nil {
		return err
	}

	if strings.TrimSpace(*vaultDir) == "" {
		return errors.New("--vault (or OFFSIDIAN_VAULT) is required")
	}

	effectivePinHash := strings.TrimSpace(*pinHash)
	if effectivePinHash == "" && *pinPlain != "" {
		log.Println("WARNING: --pin / OFFSIDIAN_PIN is for development convenience only; use `offsidian hash-pin` and OFFSIDIAN_PIN_HASH in production")
		h, err := auth.HashPIN(*pinPlain)
		if err != nil {
			return fmt.Errorf("hash dev pin: %w", err)
		}
		effectivePinHash = h
	}

	var emails []string
	for _, e := range strings.Split(*allowedEmails, ",") {
		if trimmed := strings.TrimSpace(e); trimmed != "" {
			emails = append(emails, trimmed)
		}
	}

	authMgr, err := auth.New(auth.Config{
		AllowedEmails:      emails,
		GoogleClientID:     strings.TrimSpace(*googleClientID),
		GoogleClientSecret: strings.TrimSpace(*googleClientSecret),
		GoogleRedirectURL:  strings.TrimSpace(*googleRedirectURL),
		PublicURL:          strings.TrimSpace(*publicURL),
		CFAccessTeamDomain: strings.TrimSpace(*cfTeamDomain),
		CFAccessAud:        strings.TrimSpace(*cfAud),
		PinHash:            effectivePinHash,
		SessionSecret:      []byte(*sessionSecret),
		TrustProxy:         *trustProxy,
		InsecureNoAuth:     *insecureNoAuth,
	})
	if err != nil {
		return err
	}

	if err := validateStartupSecurity(*addr, *trustProxy, *insecureNoAuth, authMgr.AnyMethodConfigured()); err != nil {
		return err
	}

	if !authMgr.AuthRequired() {
		log.Printf("WARNING: running WITHOUT authentication on %s (loopback/dev mode)", *addr)
	} else if authMgr.EphemeralSecret() {
		log.Println("WARNING: OFFSIDIAN_SESSION_SECRET is unset; using an ephemeral random secret (sessions will reset on restart)")
	}

	v, err := vault.Open(*vaultDir)
	if err != nil {
		return err
	}
	defer v.Close()

	idx, err := index.New(v)
	if err != nil {
		return fmt.Errorf("index vault: %w", err)
	}

	gitClient := git.New(v.RootDir())
	srv := api.New(v, idx, authMgr, gitClient, ui.Handler())

	httpServer := &http.Server{
		Addr:              *addr,
		Handler:           srv,
		ReadHeaderTimeout: 10 * time.Second,
		WriteTimeout:      90 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	ln, err := net.Listen("tcp", *addr)
	if err != nil {
		return fmt.Errorf("listen %s: %w", *addr, err)
	}

	m := authMgr.Methods()
	log.Printf("offsidian listening on http://%s (vault=%s notes=%d git=%t auth[google=%t cloudflare=%t pin=%t])",
		ln.Addr().String(), v.RootDir(), idx.Tree().NoteCount, gitClient.Enabled(), m.Google, m.Cloudflare, m.Pin)

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	errCh := make(chan error, 1)
	go func() {
		if err := httpServer.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
		close(errCh)
	}()

	select {
	case err := <-errCh:
		return err
	case <-ctx.Done():
		log.Println("offsidian shutting down...")
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		return httpServer.Shutdown(shutdownCtx)
	}
}

// validateStartupSecurity enforces fail-closed startup when binding non-loopback or behind a proxy with no auth.
func validateStartupSecurity(addr string, trustProxy, insecureNoAuth, anyAuth bool) error {
	if anyAuth || insecureNoAuth {
		return nil
	}
	if !isLoopbackAddr(addr) || trustProxy {
		return fmt.Errorf("refusing to start without authentication on addr=%q (trust-proxy=%t): configure Cloudflare Access (--cf-access-team-domain/--cf-access-aud), Google OAuth (--google-client-id/--google-client-secret), a PIN (--pin-hash via `offsidian hash-pin`), or pass --insecure-no-auth for trusted local/tailnet dev", addr, trustProxy)
	}
	return nil
}

func isLoopbackAddr(addr string) bool {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return false
	}
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func runHashPIN(args []string) error {
	var pin string
	if len(args) > 1 {
		return errors.New("usage: offsidian hash-pin [pin] (or pipe PIN on stdin)")
	}
	if len(args) == 1 {
		pin = args[0]
	} else {
		if fi, err := os.Stdin.Stat(); err == nil && (fi.Mode()&os.ModeCharDevice) != 0 {
			fmt.Fprint(os.Stderr, "Enter PIN: ")
		}
		r := bufio.NewReader(os.Stdin)
		line, err := r.ReadString('\n')
		if err != nil && !errors.Is(err, io.EOF) {
			return fmt.Errorf("read pin from stdin: %w", err)
		}
		pin = strings.TrimRight(line, "\r\n")
	}

	if pin == "" {
		return errors.New("pin cannot be empty")
	}
	hash, err := auth.HashPIN(pin)
	if err != nil {
		return err
	}
	fmt.Println(hash)
	return nil
}

func envStr(key, def string) string {
	if v, ok := os.LookupEnv(key); ok && v != "" {
		return v
	}
	return def
}

func envBool(key string, def bool) bool {
	v, ok := os.LookupEnv(key)
	if !ok || strings.TrimSpace(v) == "" {
		return def
	}
	b, err := strconv.ParseBool(strings.TrimSpace(v))
	if err != nil {
		return def
	}
	return b
}
