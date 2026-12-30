package auth

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const (
	sessionCookieName    = "offsidian_session"
	oauthStateCookieName = "offsidian_oauth_state"

	defaultGoogleAuthURL     = "https://accounts.google.com/o/oauth2/v2/auth"
	defaultGoogleTokenURL    = "https://oauth2.googleapis.com/token"
	defaultGoogleUserInfoURL = "https://openidconnect.googleapis.com/v1/userinfo"
	defaultSessionTTL        = 7 * 24 * time.Hour
)

// Config configures authentication methods, allowlists, and proxy trust.
type Config struct {
	AllowedEmails []string

	GoogleClientID     string
	GoogleClientSecret string
	GoogleRedirectURL  string
	PublicURL          string

	// Injectable Google endpoints for testing.
	GoogleAuthURL     string
	GoogleTokenURL    string
	GoogleUserInfoURL string

	CFAccessTeamDomain string
	CFAccessAud        string
	// Injectable Cloudflare endpoints for testing.
	CFAccessCertsURL string
	CFAccessIssuer   string

	PinHash string

	SessionSecret  []byte
	SessionTTL     time.Duration
	TrustProxy     bool
	InsecureNoAuth bool

	HTTPClient *http.Client
	Now        func() time.Time
}

// User represents the authenticated caller.
type User struct {
	Email  string `json:"email"`
	Method string `json:"method"`
}

// Methods lists enabled authentication methods.
type Methods struct {
	Google     bool `json:"google"`
	Cloudflare bool `json:"cloudflare"`
	Pin        bool `json:"pin"`
}

// Status matches GET /api/auth/status.
type Status struct {
	Authenticated bool    `json:"authenticated"`
	AuthRequired  bool    `json:"authRequired"`
	User          *User   `json:"user"`
	Methods       Methods `json:"methods"`
}

// Manager handles session signing, Google OIDC, Cloudflare Access JWTs, PIN auth, and CSRF checks.
type Manager struct {
	cfg             Config
	allowedEmails   map[string]struct{}
	primaryEmail    string
	secret          []byte
	ephemeralSecret bool
	methods         Methods
	authRequired    bool
	cf              *cfVerifier
	pinLimiter      *pinRateLimiter
	httpClient      *http.Client
	now             func() time.Time
}

type sessionPayload struct {
	Email  string `json:"email"`
	Method string `json:"method"`
	Exp    int64  `json:"exp"`
}

type oauthStatePayload struct {
	State    string `json:"state"`
	Verifier string `json:"verifier"`
	Next     string `json:"next"`
	Exp      int64  `json:"exp"`
}

type userContextKey struct{}

// New initializes a Manager from cfg.
func New(cfg Config) (*Manager, error) {
	if cfg.GoogleAuthURL == "" {
		cfg.GoogleAuthURL = defaultGoogleAuthURL
	}
	if cfg.GoogleTokenURL == "" {
		cfg.GoogleTokenURL = defaultGoogleTokenURL
	}
	if cfg.GoogleUserInfoURL == "" {
		cfg.GoogleUserInfoURL = defaultGoogleUserInfoURL
	}
	if cfg.SessionTTL <= 0 {
		cfg.SessionTTL = defaultSessionTTL
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = &http.Client{Timeout: 10 * time.Second}
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}

	allowed := make(map[string]struct{}, len(cfg.AllowedEmails))
	var primary string
	for _, raw := range cfg.AllowedEmails {
		e := strings.ToLower(strings.TrimSpace(raw))
		if e == "" {
			continue
		}
		if primary == "" {
			primary = e
		}
		allowed[e] = struct{}{}
	}

	methods := Methods{
		Google:     cfg.GoogleClientID != "" && cfg.GoogleClientSecret != "",
		Cloudflare: cfg.CFAccessTeamDomain != "" && cfg.CFAccessAud != "",
		Pin:        cfg.PinHash != "",
	}

	if (methods.Google || methods.Cloudflare) && len(allowed) == 0 {
		return nil, errors.New("allowed-emails must not be empty when Google or Cloudflare Access auth is enabled")
	}

	var secret []byte
	ephemeral := false
	if len(cfg.SessionSecret) > 0 {
		secret = append([]byte(nil), cfg.SessionSecret...)
	} else {
		secret = make([]byte, 32)
		if _, err := rand.Read(secret); err != nil {
			return nil, fmt.Errorf("generate session secret: %w", err)
		}
		ephemeral = true
	}

	authRequired := !cfg.InsecureNoAuth && (methods.Google || methods.Cloudflare || methods.Pin)

	var cf *cfVerifier
	if methods.Cloudflare {
		cf = newCFVerifier(cfg.CFAccessTeamDomain, cfg.CFAccessAud, cfg.CFAccessCertsURL, cfg.CFAccessIssuer, cfg.HTTPClient, nowFn)
	}

	return &Manager{
		cfg:             cfg,
		allowedEmails:   allowed,
		primaryEmail:    primary,
		secret:          secret,
		ephemeralSecret: ephemeral,
		methods:         methods,
		authRequired:    authRequired,
		cf:              cf,
		pinLimiter:      newPinRateLimiter(nowFn),
		httpClient:      cfg.HTTPClient,
		now:             nowFn,
	}, nil
}

// EphemeralSecret reports whether the session secret was randomly generated at startup.
func (m *Manager) EphemeralSecret() bool { return m.ephemeralSecret }

// AuthRequired reports whether requests must authenticate.
func (m *Manager) AuthRequired() bool { return m.authRequired }

// AnyMethodConfigured reports whether at least one auth mechanism is enabled.
func (m *Manager) AnyMethodConfigured() bool {
	return m.methods.Google || m.methods.Cloudflare || m.methods.Pin
}

// Methods returns the configured authentication methods.
func (m *Manager) Methods() Methods { return m.methods }

func (m *Manager) isEmailAllowed(email string) bool {
	_, ok := m.allowedEmails[strings.ToLower(strings.TrimSpace(email))]
	return ok
}

// Authenticate inspects the request for Cloudflare Access JWT or signed session cookie.
func (m *Manager) Authenticate(r *http.Request) (*User, bool) {
	if !m.authRequired {
		return &User{Email: "", Method: "none"}, true
	}

	if m.methods.Cloudflare && m.cf != nil {
		token := strings.TrimSpace(r.Header.Get("Cf-Access-Jwt-Assertion"))
		if token == "" {
			if c, err := r.Cookie("CF_Authorization"); err == nil {
				token = strings.TrimSpace(c.Value)
			}
		}
		if token != "" {
			if email, err := m.cf.Verify(r.Context(), token); err == nil && m.isEmailAllowed(email) {
				return &User{Email: email, Method: "cloudflare"}, true
			}
		}
	}

	if m.methods.Google || m.methods.Pin {
		if c, err := r.Cookie(sessionCookieName); err == nil && c.Value != "" {
			var sess sessionPayload
			if m.verifySignedToken(c.Value, &sess) && m.now().Unix() < sess.Exp {
				switch sess.Method {
				case "google":
					if m.methods.Google && m.isEmailAllowed(sess.Email) {
						return &User{Email: sess.Email, Method: "google"}, true
					}
				case "pin":
					if m.methods.Pin {
						return &User{Email: sess.Email, Method: "pin"}, true
					}
				}
			}
		}
	}

	return nil, false
}

// StatusFor builds the GET /api/auth/status payload for r.
func (m *Manager) StatusFor(r *http.Request) Status {
	user, ok := m.Authenticate(r)
	return Status{
		Authenticated: ok,
		AuthRequired:  m.authRequired,
		User:          user,
		Methods:       m.methods,
	}
}

// HandleStatus serves GET /api/auth/status.
func (m *Manager) HandleStatus(w http.ResponseWriter, r *http.Request) {
	writeAuthJSON(w, http.StatusOK, m.StatusFor(r))
}

// HandleGoogleLogin starts the Google OIDC Authorization Code + PKCE S256 flow.
func (m *Manager) HandleGoogleLogin(w http.ResponseWriter, r *http.Request) {
	if !m.methods.Google {
		writeAuthError(w, http.StatusNotFound, "google sign-in not enabled", "method_disabled")
		return
	}

	state, err := randomURLToken(32)
	if err != nil {
		writeAuthError(w, http.StatusInternalServerError, "failed to generate state", "internal_error")
		return
	}
	verifier, err := randomURLToken(32)
	if err != nil {
		writeAuthError(w, http.StatusInternalServerError, "failed to generate pkce verifier", "internal_error")
		return
	}

	next := sanitizeNextPath(r.URL.Query().Get("next"))
	stateToken, err := m.signToken(oauthStatePayload{
		State:    state,
		Verifier: verifier,
		Next:     next,
		Exp:      m.now().Add(10 * time.Minute).Unix(),
	})
	if err != nil {
		writeAuthError(w, http.StatusInternalServerError, "failed to sign state", "internal_error")
		return
	}

	http.SetCookie(w, &http.Cookie{
		Name:     oauthStateCookieName,
		Value:    stateToken,
		Path:     "/api/auth/google/callback",
		MaxAge:   600,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   m.isSecureRequest(r),
	})

	challengeSum := sha256.Sum256([]byte(verifier))
	challenge := base64.RawURLEncoding.EncodeToString(challengeSum[:])

	q := url.Values{}
	q.Set("client_id", m.cfg.GoogleClientID)
	q.Set("redirect_uri", m.googleRedirectURL(r))
	q.Set("response_type", "code")
	q.Set("scope", "openid email")
	q.Set("state", state)
	q.Set("code_challenge", challenge)
	q.Set("code_challenge_method", "S256")
	q.Set("prompt", "select_account")

	http.Redirect(w, r, m.cfg.GoogleAuthURL+"?"+q.Encode(), http.StatusFound)
}

// HandleGoogleCallback completes the Google OIDC PKCE exchange, validates email_verified & allowlist,
// sets a signed HttpOnly session cookie, and redirects to next.
func (m *Manager) HandleGoogleCallback(w http.ResponseWriter, r *http.Request) {
	if !m.methods.Google {
		writeAuthError(w, http.StatusNotFound, "google sign-in not enabled", "method_disabled")
		return
	}

	// Always clear state cookie on callback.
	http.SetCookie(w, &http.Cookie{
		Name:     oauthStateCookieName,
		Value:    "",
		Path:     "/api/auth/google/callback",
		MaxAge:   -1,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   m.isSecureRequest(r),
	})

	if oauthErr := r.URL.Query().Get("error"); oauthErr != "" {
		writeAuthError(w, http.StatusUnauthorized, "google sign-in cancelled or failed", "oauth_error")
		return
	}

	stateCookie, err := r.Cookie(oauthStateCookieName)
	if err != nil || stateCookie.Value == "" {
		writeAuthError(w, http.StatusBadRequest, "missing oauth state", "invalid_state")
		return
	}
	var st oauthStatePayload
	if !m.verifySignedToken(stateCookie.Value, &st) || m.now().Unix() >= st.Exp {
		writeAuthError(w, http.StatusBadRequest, "expired or invalid oauth state", "invalid_state")
		return
	}

	gotState := r.URL.Query().Get("state")
	if subtle.ConstantTimeCompare([]byte(gotState), []byte(st.State)) != 1 {
		writeAuthError(w, http.StatusBadRequest, "oauth state mismatch", "invalid_state")
		return
	}

	code := r.URL.Query().Get("code")
	if code == "" {
		writeAuthError(w, http.StatusBadRequest, "missing authorization code", "missing_code")
		return
	}

	accessToken, err := m.exchangeGoogleCode(r.Context(), code, st.Verifier, m.googleRedirectURL(r))
	if err != nil {
		writeAuthError(w, http.StatusUnauthorized, "oauth token exchange failed", "oauth_exchange_failed")
		return
	}

	email, verified, err := m.fetchGoogleUserInfo(r.Context(), accessToken)
	if err != nil {
		writeAuthError(w, http.StatusUnauthorized, "failed to verify google account", "oauth_userinfo_failed")
		return
	}
	if !verified {
		writeAuthError(w, http.StatusForbidden, "google email is not verified", "email_not_verified")
		return
	}
	if !m.isEmailAllowed(email) {
		writeAuthError(w, http.StatusForbidden, "account is not authorized for this vault", "email_not_allowed")
		return
	}

	if err := m.setSessionCookie(w, r, email, "google"); err != nil {
		writeAuthError(w, http.StatusInternalServerError, "failed to create session", "internal_error")
		return
	}

	http.Redirect(w, r, sanitizeNextPath(st.Next), http.StatusFound)
}

func (m *Manager) exchangeGoogleCode(ctx context.Context, code, verifier, redirectURI string) (string, error) {
	form := url.Values{}
	form.Set("client_id", m.cfg.GoogleClientID)
	form.Set("client_secret", m.cfg.GoogleClientSecret)
	form.Set("code", code)
	form.Set("code_verifier", verifier)
	form.Set("grant_type", "authorization_code")
	form.Set("redirect_uri", redirectURI)

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, m.cfg.GoogleTokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")

	resp, err := m.httpClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("token endpoint status %d", resp.StatusCode)
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return "", err
	}
	var tok struct {
		AccessToken string `json:"access_token"`
	}
	if err := json.Unmarshal(body, &tok); err != nil || tok.AccessToken == "" {
		return "", errors.New("missing access_token in token response")
	}
	return tok.AccessToken, nil
}

func (m *Manager) fetchGoogleUserInfo(ctx context.Context, accessToken string) (string, bool, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, m.cfg.GoogleUserInfoURL, nil)
	if err != nil {
		return "", false, err
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)

	resp, err := m.httpClient.Do(req)
	if err != nil {
		return "", false, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", false, fmt.Errorf("userinfo endpoint status %d", resp.StatusCode)
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return "", false, err
	}
	var ui struct {
		Email         string `json:"email"`
		EmailVerified bool   `json:"email_verified"`
	}
	if err := json.Unmarshal(body, &ui); err != nil {
		return "", false, err
	}
	return strings.ToLower(strings.TrimSpace(ui.Email)), ui.EmailVerified, nil
}

// HandlePINLogin verifies POST /api/auth/pin with scrypt and per-IP + global rate limiting.
func (m *Manager) HandlePINLogin(w http.ResponseWriter, r *http.Request) {
	if !m.methods.Pin {
		writeAuthError(w, http.StatusNotFound, "passcode sign-in not enabled", "method_disabled")
		return
	}
	if err := m.CheckCSRF(r); err != nil {
		writeAuthError(w, http.StatusForbidden, "cross-origin request blocked", "csrf_blocked")
		return
	}

	ip := m.clientIP(r)
	if ok, retrySec := m.pinLimiter.Allow(ip); !ok {
		w.Header().Set("Retry-After", strconv.Itoa(retrySec))
		writeAuthJSON(w, http.StatusTooManyRequests, map[string]any{
			"error":         "too many attempts",
			"code":          "rate_limited",
			"retryAfterSec": retrySec,
		})
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	var body struct {
		Pin string `json:"pin"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeAuthError(w, http.StatusBadRequest, "invalid request body", "bad_request")
		return
	}

	if !VerifyPIN(body.Pin, m.cfg.PinHash) {
		m.pinLimiter.RecordFailure(ip)
		writeAuthError(w, http.StatusUnauthorized, "invalid passcode", "invalid_pin")
		return
	}

	m.pinLimiter.RecordSuccess(ip)
	if err := m.setSessionCookie(w, r, m.primaryEmail, "pin"); err != nil {
		writeAuthError(w, http.StatusInternalServerError, "failed to create session", "internal_error")
		return
	}
	writeAuthJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// HandleLogout clears the session cookie on POST /api/auth/logout.
func (m *Manager) HandleLogout(w http.ResponseWriter, r *http.Request) {
	if err := m.CheckCSRF(r); err != nil {
		writeAuthError(w, http.StatusForbidden, "cross-origin request blocked", "csrf_blocked")
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   m.isSecureRequest(r),
	})
	writeAuthJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// SecurityHeaders adds standard defensive HTTP headers to all responses.
func SecurityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "same-origin")
		next.ServeHTTP(w, r)
	})
}

// RequireAPIAuth protects /api/* endpoints except /api/health and /api/auth/*,
// and enforces CSRF protection on mutating authenticated requests.
func (m *Manager) RequireAPIAuth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/health" || strings.HasPrefix(r.URL.Path, "/api/auth/") {
			next.ServeHTTP(w, r)
			return
		}
		if !strings.HasPrefix(r.URL.Path, "/api/") {
			next.ServeHTTP(w, r)
			return
		}

		user, ok := m.Authenticate(r)
		if !ok {
			writeAuthError(w, http.StatusUnauthorized, "authentication required", "unauthorized")
			return
		}

		if isMutatingMethod(r.Method) && m.usesCookieAuth(r, user) {
			if err := m.CheckCSRF(r); err != nil {
				writeAuthError(w, http.StatusForbidden, "cross-origin request blocked", "csrf_blocked")
				return
			}
		}

		ctx := context.WithValue(r.Context(), userContextKey{}, user)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

func (m *Manager) usesCookieAuth(r *http.Request, user *User) bool {
	if user == nil {
		return false
	}
	if user.Method == "google" || user.Method == "pin" {
		return true
	}
	if user.Method == "cloudflare" && r.Header.Get("Cf-Access-Jwt-Assertion") == "" {
		// Authenticated via CF_Authorization cookie.
		return true
	}
	return false
}

// CheckCSRF rejects cross-origin mutating requests using Sec-Fetch-Site and Origin headers.
func (m *Manager) CheckCSRF(r *http.Request) error {
	if !isMutatingMethod(r.Method) {
		return nil
	}

	if sfs := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site"))); sfs != "" {
		if sfs != "same-origin" && sfs != "none" {
			return errors.New("cross-site Sec-Fetch-Site rejected")
		}
	}

	if origin := strings.TrimSpace(r.Header.Get("Origin")); origin != "" {
		u, err := url.Parse(origin)
		if err != nil || u.Host == "" {
			return errors.New("malformed Origin header")
		}
		expectedHost := m.effectiveHost(r)
		if !strings.EqualFold(u.Host, expectedHost) {
			return fmt.Errorf("origin host %q does not match %q", u.Host, expectedHost)
		}
	}

	return nil
}

func (m *Manager) setSessionCookie(w http.ResponseWriter, r *http.Request, email, method string) error {
	tok, err := m.signToken(sessionPayload{
		Email:  email,
		Method: method,
		Exp:    m.now().Add(m.cfg.SessionTTL).Unix(),
	})
	if err != nil {
		return err
	}
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    tok,
		Path:     "/",
		MaxAge:   int(m.cfg.SessionTTL.Seconds()),
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   m.isSecureRequest(r),
	})
	return nil
}

func (m *Manager) signToken(v any) (string, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return "", err
	}
	payload := base64.RawURLEncoding.EncodeToString(raw)
	mac := hmac.New(sha256.New, m.secret)
	_, _ = mac.Write([]byte(payload))
	sig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return payload + "." + sig, nil
}

func (m *Manager) verifySignedToken(token string, out any) bool {
	payload, sigStr, ok := strings.Cut(token, ".")
	if !ok || payload == "" || sigStr == "" {
		return false
	}
	gotSig, err := base64.RawURLEncoding.DecodeString(sigStr)
	if err != nil {
		return false
	}
	mac := hmac.New(sha256.New, m.secret)
	_, _ = mac.Write([]byte(payload))
	if !hmac.Equal(gotSig, mac.Sum(nil)) {
		return false
	}
	raw, err := base64.RawURLEncoding.DecodeString(payload)
	if err != nil {
		return false
	}
	return json.Unmarshal(raw, out) == nil
}

func (m *Manager) googleRedirectURL(r *http.Request) string {
	if m.cfg.GoogleRedirectURL != "" {
		return m.cfg.GoogleRedirectURL
	}
	if m.cfg.PublicURL != "" {
		return strings.TrimRight(m.cfg.PublicURL, "/") + "/api/auth/google/callback"
	}
	scheme := "http"
	if m.isSecureRequest(r) {
		scheme = "https"
	}
	return scheme + "://" + m.effectiveHost(r) + "/api/auth/google/callback"
}

func (m *Manager) isSecureRequest(r *http.Request) bool {
	if r.TLS != nil {
		return true
	}
	if m.cfg.TrustProxy {
		proto := firstCSV(r.Header.Get("X-Forwarded-Proto"))
		if strings.EqualFold(proto, "https") {
			return true
		}
	}
	return false
}

func (m *Manager) effectiveHost(r *http.Request) string {
	if m.cfg.TrustProxy {
		if xfh := firstCSV(r.Header.Get("X-Forwarded-Host")); xfh != "" {
			return xfh
		}
	}
	return r.Host
}

func (m *Manager) clientIP(r *http.Request) string {
	if m.cfg.TrustProxy {
		if cfIP := strings.TrimSpace(r.Header.Get("CF-Connecting-IP")); cfIP != "" {
			return cfIP
		}
		if xff := firstCSV(r.Header.Get("X-Forwarded-For")); xff != "" {
			return xff
		}
	}
	host, _, err := net.SplitHostPort(strings.TrimSpace(r.RemoteAddr))
	if err == nil && host != "" {
		return host
	}
	return strings.TrimSpace(r.RemoteAddr)
}

func firstCSV(v string) string {
	if i := strings.IndexByte(v, ','); i >= 0 {
		v = v[:i]
	}
	return strings.TrimSpace(v)
}

func isMutatingMethod(method string) bool {
	switch method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return false
	default:
		return true
	}
}

func sanitizeNextPath(next string) string {
	if next == "" || !strings.HasPrefix(next, "/") || strings.HasPrefix(next, "//") || strings.ContainsRune(next, '\\') {
		return "/"
	}
	return next
}

func randomURLToken(nBytes int) (string, error) {
	b := make([]byte, nBytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

func writeAuthJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeAuthError(w http.ResponseWriter, status int, msg, code string) {
	writeAuthJSON(w, status, map[string]string{
		"error": msg,
		"code":  code,
	})
}
