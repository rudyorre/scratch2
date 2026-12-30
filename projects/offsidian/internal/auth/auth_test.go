package auth

import (
	"bytes"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestPINHashVerifyAndRateLimiting(t *testing.T) {
	hash, err := HashPIN("s3cr3t-pin")
	if err != nil {
		t.Fatal(err)
	}
	if !VerifyPIN("s3cr3t-pin", hash) {
		t.Fatal("VerifyPIN failed for matching PIN")
	}
	if VerifyPIN("wrong-pin", hash) {
		t.Fatal("VerifyPIN succeeded for wrong PIN")
	}

	now := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
	mgr, err := New(Config{
		AllowedEmails: []string{"rudyorre@gmail.com"},
		PinHash:       hash,
		SessionSecret: []byte("test-secret-key-32-bytes-minimum"),
		TrustProxy:    true,
		Now:           func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}

	postPIN := func(pin, ip string, https bool) *httptest.ResponseRecorder {
		body, _ := json.Marshal(map[string]string{"pin": pin})
		req := httptest.NewRequest(http.MethodPost, "http://vault.test/api/auth/pin", bytes.NewReader(body))
		req.RemoteAddr = ip + ":12345"
		req.Header.Set("Origin", "http://vault.test")
		if https {
			req.Header.Set("X-Forwarded-Proto", "https")
		}
		rr := httptest.NewRecorder()
		mgr.HandlePINLogin(rr, req)
		return rr
	}

	// First 5 failures -> 401.
	for i := 1; i <= 5; i++ {
		rr := postPIN("bad", "10.0.0.1", false)
		if rr.Code != http.StatusUnauthorized {
			t.Fatalf("attempt %d: status = %d, want 401", i, rr.Code)
		}
	}

	// 6th attempt (same IP) -> 429 with retryAfterSec=60.
	rr := postPIN("s3cr3t-pin", "10.0.0.1", false)
	if rr.Code != http.StatusTooManyRequests {
		t.Fatalf("6th attempt status = %d, want 429", rr.Code)
	}
	var rateResp struct {
		Code          string `json:"code"`
		RetryAfterSec int    `json:"retryAfterSec"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &rateResp); err != nil {
		t.Fatal(err)
	}
	if rateResp.Code != "rate_limited" || rateResp.RetryAfterSec != 60 {
		t.Fatalf("rateResp = %+v, want rate_limited/60", rateResp)
	}

	// Global limiter also blocks a rotated IP while locked out.
	rrRotated := postPIN("s3cr3t-pin", "10.0.0.99", false)
	if rrRotated.Code != http.StatusTooManyRequests {
		t.Fatalf("rotated IP status = %d, want 429 (global lockout)", rrRotated.Code)
	}

	// Advance past first 60s window; 1 more failure triggers 120s exponential backoff.
	now = now.Add(61 * time.Second)
	if rr := postPIN("bad", "10.0.0.1", false); rr.Code != http.StatusUnauthorized {
		t.Fatalf("post-window bad attempt status = %d, want 401", rr.Code)
	}
	rr2 := postPIN("s3cr3t-pin", "10.0.0.1", false)
	if rr2.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429 after 6th failure, got %d", rr2.Code)
	}
	_ = json.Unmarshal(rr2.Body.Bytes(), &rateResp)
	if rateResp.RetryAfterSec != 120 {
		t.Fatalf("exponential backoff retryAfterSec = %d, want 120", rateResp.RetryAfterSec)
	}

	// Advance past 120s window -> valid PIN succeeds and sets Secure HttpOnly cookie under forwarded HTTPS.
	now = now.Add(121 * time.Second)
	rrOK := postPIN("s3cr3t-pin", "10.0.0.1", true)
	if rrOK.Code != http.StatusOK {
		t.Fatalf("valid PIN status = %d, want 200", rrOK.Code)
	}
	cookies := rrOK.Result().Cookies()
	if len(cookies) == 0 || cookies[0].Name != sessionCookieName || !cookies[0].HttpOnly || !cookies[0].Secure || cookies[0].SameSite != http.SameSiteLaxMode {
		t.Fatalf("unexpected session cookie: %+v", cookies)
	}

	// Cookie authenticates subsequent request.
	checkReq := httptest.NewRequest(http.MethodGet, "http://vault.test/api/auth/status", nil)
	checkReq.AddCookie(cookies[0])
	user, ok := mgr.Authenticate(checkReq)
	if !ok || user.Method != "pin" {
		t.Fatalf("Authenticate with session cookie failed: user=%+v ok=%t", user, ok)
	}
}

func TestGoogleOAuthCallbackAndAllowlist(t *testing.T) {
	var wantChallenge string
	var userinfoEmail string
	var userinfoVerified bool

	oauthServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/token":
			if err := r.ParseForm(); err != nil {
				http.Error(w, "bad form", http.StatusBadRequest)
				return
			}
			verifier := r.FormValue("code_verifier")
			sum := sha256.Sum256([]byte(verifier))
			gotChallenge := base64.RawURLEncoding.EncodeToString(sum[:])
			if gotChallenge != wantChallenge {
				http.Error(w, "pkce mismatch", http.StatusBadRequest)
				return
			}
			if r.FormValue("client_id") != "cid" || r.FormValue("client_secret") != "csec" || r.FormValue("code") != "authcode123" {
				http.Error(w, "bad creds/code", http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"access_token": "tok-xyz"})
		case "/userinfo":
			if r.Header.Get("Authorization") != "Bearer tok-xyz" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"email":          userinfoEmail,
				"email_verified": userinfoVerified,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer oauthServer.Close()

	mgr, err := New(Config{
		AllowedEmails:      []string{"rudyorre@gmail.com"},
		GoogleClientID:     "cid",
		GoogleClientSecret: "csec",
		PublicURL:          "https://vault.example.com",
		GoogleAuthURL:      oauthServer.URL + "/auth",
		GoogleTokenURL:     oauthServer.URL + "/token",
		GoogleUserInfoURL:  oauthServer.URL + "/userinfo",
		SessionSecret:      []byte("google-test-session-secret-bytes"),
		HTTPClient:         oauthServer.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}

	startLogin := func(next string) (state string, stateCookie *http.Cookie) {
		req := httptest.NewRequest(http.MethodGet, "https://vault.example.com/api/auth/google/login?next="+url.QueryEscape(next), nil)
		rr := httptest.NewRecorder()
		mgr.HandleGoogleLogin(rr, req)
		if rr.Code != http.StatusFound {
			t.Fatalf("login status = %d, want 302", rr.Code)
		}
		loc, err := url.Parse(rr.Header().Get("Location"))
		if err != nil {
			t.Fatal(err)
		}
		wantChallenge = loc.Query().Get("code_challenge")
		if loc.Query().Get("code_challenge_method") != "S256" || wantChallenge == "" {
			t.Fatalf("missing PKCE S256 params in %s", loc)
		}
		for _, c := range rr.Result().Cookies() {
			if c.Name == oauthStateCookieName {
				stateCookie = c
			}
		}
		if stateCookie == nil {
			t.Fatal("missing oauth state cookie")
		}
		return loc.Query().Get("state"), stateCookie
	}

	// 1. Happy path for allowlisted verified email.
	userinfoEmail = "RudyOrre@gmail.com"
	userinfoVerified = true
	state, stateCookie := startLogin("/notes/README.md")

	cbReq := httptest.NewRequest(http.MethodGet, "https://vault.example.com/api/auth/google/callback?code=authcode123&state="+url.QueryEscape(state), nil)
	cbReq.AddCookie(stateCookie)
	cbRR := httptest.NewRecorder()
	mgr.HandleGoogleCallback(cbRR, cbReq)
	if cbRR.Code != http.StatusFound || cbRR.Header().Get("Location") != "/notes/README.md" {
		t.Fatalf("callback status=%d location=%q body=%s", cbRR.Code, cbRR.Header().Get("Location"), cbRR.Body.String())
	}
	var sessCookie *http.Cookie
	for _, c := range cbRR.Result().Cookies() {
		if c.Name == sessionCookieName {
			sessCookie = c
		}
	}
	if sessCookie == nil {
		t.Fatal("expected session cookie after Google login")
	}
	authedReq := httptest.NewRequest(http.MethodGet, "https://vault.example.com/api/tree", nil)
	authedReq.AddCookie(sessCookie)
	user, ok := mgr.Authenticate(authedReq)
	if !ok || user.Email != "rudyorre@gmail.com" || user.Method != "google" {
		t.Fatalf("Authenticate failed: user=%+v ok=%t", user, ok)
	}

	// 2. Non-allowlisted email rejected with 403.
	userinfoEmail = "attacker@evil.com"
	userinfoVerified = true
	state, stateCookie = startLogin("//evil.com")
	cbReq = httptest.NewRequest(http.MethodGet, "https://vault.example.com/api/auth/google/callback?code=authcode123&state="+url.QueryEscape(state), nil)
	cbReq.AddCookie(stateCookie)
	cbRR = httptest.NewRecorder()
	mgr.HandleGoogleCallback(cbRR, cbReq)
	if cbRR.Code != http.StatusForbidden {
		t.Fatalf("non-allowlisted email status = %d, want 403", cbRR.Code)
	}

	// 3. Unverified email rejected with 403.
	userinfoEmail = "rudyorre@gmail.com"
	userinfoVerified = false
	state, stateCookie = startLogin("/")
	cbReq = httptest.NewRequest(http.MethodGet, "https://vault.example.com/api/auth/google/callback?code=authcode123&state="+url.QueryEscape(state), nil)
	cbReq.AddCookie(stateCookie)
	cbRR = httptest.NewRecorder()
	mgr.HandleGoogleCallback(cbRR, cbReq)
	if cbRR.Code != http.StatusForbidden {
		t.Fatalf("unverified email status = %d, want 403", cbRR.Code)
	}

	// 4. State mismatch rejected with 400.
	state, stateCookie = startLogin("/")
	cbReq = httptest.NewRequest(http.MethodGet, "https://vault.example.com/api/auth/google/callback?code=authcode123&state=wrong-"+state, nil)
	cbReq.AddCookie(stateCookie)
	cbRR = httptest.NewRecorder()
	mgr.HandleGoogleCallback(cbRR, cbReq)
	if cbRR.Code != http.StatusBadRequest {
		t.Fatalf("state mismatch status = %d, want 400", cbRR.Code)
	}
}

func TestCloudflareAccessRS256JWT(t *testing.T) {
	privKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	otherKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}

	var fetchCount atomic.Int32
	jwksServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fetchCount.Add(1)
		nB64 := base64.RawURLEncoding.EncodeToString(privKey.N.Bytes())
		eB64 := base64.RawURLEncoding.EncodeToString(big.NewInt(int64(privKey.E)).Bytes())
		_ = json.NewEncoder(w).Encode(map[string]any{
			"keys": []map[string]string{
				{"kid": "kid-1", "kty": "RSA", "alg": "RS256", "n": nB64, "e": eB64},
			},
		})
	}))
	defer jwksServer.Close()

	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	mgr, err := New(Config{
		AllowedEmails:      []string{"rudyorre@gmail.com"},
		CFAccessTeamDomain: "rudyteam",
		CFAccessAud:        "aud-tag-123",
		CFAccessCertsURL:   jwksServer.URL,
		HTTPClient:         jwksServer.Client(),
		Now:                func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}

	signJWT := func(key *rsa.PrivateKey, hdr map[string]any, claims map[string]any) string {
		hJSON, _ := json.Marshal(hdr)
		cJSON, _ := json.Marshal(claims)
		input := base64.RawURLEncoding.EncodeToString(hJSON) + "." + base64.RawURLEncoding.EncodeToString(cJSON)
		digest := sha256.Sum256([]byte(input))
		sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, digest[:])
		if err != nil {
			t.Fatal(err)
		}
		return input + "." + base64.RawURLEncoding.EncodeToString(sig)
	}

	validClaims := func() map[string]any {
		return map[string]any{
			"aud":   []string{"aud-tag-123"},
			"iss":   "https://rudyteam.cloudflareaccess.com",
			"email": "rudyorre@gmail.com",
			"exp":   now.Add(5 * time.Minute).Unix(),
			"nbf":   now.Add(-1 * time.Minute).Unix(),
		}
	}

	// Valid JWT authenticates and caches JWKS.
	tok := signJWT(privKey, map[string]any{"alg": "RS256", "kid": "kid-1"}, validClaims())
	req := httptest.NewRequest(http.MethodGet, "https://vault.example.com/api/tree", nil)
	req.Header.Set("Cf-Access-Jwt-Assertion", tok)
	user, ok := mgr.Authenticate(req)
	if !ok || user.Email != "rudyorre@gmail.com" || user.Method != "cloudflare" {
		t.Fatalf("valid CF JWT failed: user=%+v ok=%t", user, ok)
	}
	// Second verification hits cache without refetching JWKS.
	if _, ok := mgr.Authenticate(req); !ok {
		t.Fatal("cached CF JWT verification failed")
	}
	if fetchCount.Load() != 1 {
		t.Errorf("expected JWKS fetched once, got %d", fetchCount.Load())
	}

	// Invalid cases MUST all be rejected.
	cases := []struct {
		name  string
		token string
	}{
		{"wrong key signature", signJWT(otherKey, map[string]any{"alg": "RS256", "kid": "kid-1"}, validClaims())},
		{"expired", signJWT(privKey, map[string]any{"alg": "RS256", "kid": "kid-1"}, func() map[string]any {
			c := validClaims()
			c["exp"] = now.Add(-1 * time.Second).Unix()
			return c
		}())},
		{"not yet valid", signJWT(privKey, map[string]any{"alg": "RS256", "kid": "kid-1"}, func() map[string]any {
			c := validClaims()
			c["nbf"] = now.Add(5 * time.Minute).Unix()
			return c
		}())},
		{"wrong aud", signJWT(privKey, map[string]any{"alg": "RS256", "kid": "kid-1"}, func() map[string]any {
			c := validClaims()
			c["aud"] = []string{"other-aud"}
			return c
		}())},
		{"wrong iss", signJWT(privKey, map[string]any{"alg": "RS256", "kid": "kid-1"}, func() map[string]any {
			c := validClaims()
			c["iss"] = "https://evil.cloudflareaccess.com"
			return c
		}())},
		{"unlisted email", signJWT(privKey, map[string]any{"alg": "RS256", "kid": "kid-1"}, func() map[string]any {
			c := validClaims()
			c["email"] = "stranger@example.com"
			return c
		}())},
		{"alg none", signJWT(privKey, map[string]any{"alg": "none", "kid": "kid-1"}, validClaims())},
	}

	for _, tc := range cases {
		r := httptest.NewRequest(http.MethodGet, "https://vault.example.com/api/tree", nil)
		r.Header.Set("Cf-Access-Jwt-Assertion", tc.token)
		if user, ok := mgr.Authenticate(r); ok {
			t.Errorf("case %q unexpectedly succeeded as %+v", tc.name, user)
		}
	}
}

func TestCSRFProtection(t *testing.T) {
	mgr, err := New(Config{
		AllowedEmails: []string{"rudyorre@gmail.com"},
		PinHash:       "scrypt$32768$8$1$abcdefghijklmnop$0123456789abcdef0123456789abcdef",
	})
	if err != nil {
		t.Fatal(err)
	}

	makeReq := func(method, host, origin, sfs string) *http.Request {
		req := httptest.NewRequest(method, "http://"+host+"/api/note?path=a.md", strings.NewReader(`{}`))
		req.Host = host
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		if sfs != "" {
			req.Header.Set("Sec-Fetch-Site", sfs)
		}
		return req
	}

	if err := mgr.CheckCSRF(makeReq(http.MethodGet, "vault.test", "https://evil.com", "cross-site")); err != nil {
		t.Errorf("GET should bypass CSRF check: %v", err)
	}
	if err := mgr.CheckCSRF(makeReq(http.MethodPut, "vault.test", "http://vault.test", "same-origin")); err != nil {
		t.Errorf("same-origin PUT should pass: %v", err)
	}
	if err := mgr.CheckCSRF(makeReq(http.MethodPut, "vault.test", "https://evil.com", "cross-site")); err == nil {
		t.Error("cross-site PUT must fail")
	}
	if err := mgr.CheckCSRF(makeReq(http.MethodPost, "vault.test", "https://sub.vault.test", "same-site")); err == nil {
		t.Error("same-site PUT/POST must fail")
	}
	if err := mgr.CheckCSRF(makeReq(http.MethodDelete, "vault.test", "https://evil.com", "")); err == nil {
		t.Error("mismatched Origin must fail")
	}
}
