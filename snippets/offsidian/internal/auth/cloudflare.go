package auth

import (
	"context"
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	cfCacheTTL        = 15 * time.Minute
	cfMinRefreshDelay = 5 * time.Second
)

type cfVerifier struct {
	issuer   string
	aud      string
	certsURL string
	client   *http.Client
	now      func() time.Time

	mu          sync.RWMutex
	keys        map[string]*rsa.PublicKey
	fetchedAt   time.Time
	lastAttempt time.Time
}

func newCFVerifier(teamDomain, aud, certsURL, issuer string, client *http.Client, nowFn func() time.Time) *cfVerifier {
	domain := normalizeCFDomain(teamDomain)
	if issuer == "" {
		issuer = "https://" + domain
	}
	if certsURL == "" {
		certsURL = "https://" + domain + "/cdn-cgi/access/certs"
	}
	if client == nil {
		client = &http.Client{Timeout: 10 * time.Second}
	}
	if nowFn == nil {
		nowFn = time.Now
	}
	return &cfVerifier{
		issuer:   strings.TrimRight(issuer, "/"),
		aud:      aud,
		certsURL: certsURL,
		client:   client,
		now:      nowFn,
		keys:     make(map[string]*rsa.PublicKey),
	}
}

func normalizeCFDomain(raw string) string {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "https://")
	s = strings.TrimPrefix(s, "http://")
	s = strings.TrimRight(s, "/")
	if s != "" && !strings.Contains(s, ".") {
		s += ".cloudflareaccess.com"
	}
	return s
}

type jwtHeader struct {
	Alg string `json:"alg"`
	Kid string `json:"kid"`
}

type cfClaims struct {
	Aud   audienceClaim `json:"aud"`
	Iss   string        `json:"iss"`
	Email string        `json:"email"`
	Exp   int64         `json:"exp"`
	Nbf   int64         `json:"nbf"`
}

// audienceClaim accepts either a JSON string or an array of strings per RFC 7519.
type audienceClaim []string

func (a *audienceClaim) UnmarshalJSON(data []byte) error {
	var single string
	if err := json.Unmarshal(data, &single); err == nil {
		*a = []string{single}
		return nil
	}
	var multi []string
	if err := json.Unmarshal(data, &multi); err != nil {
		return err
	}
	*a = multi
	return nil
}

func (a audienceClaim) contains(target string) bool {
	for _, s := range a {
		if s == target {
			return true
		}
	}
	return false
}

// Verify validates a Cloudflare Access RS256 JWT and returns the authenticated email.
func (v *cfVerifier) Verify(ctx context.Context, token string) (string, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return "", errors.New("malformed jwt")
	}

	hdrBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return "", errors.New("invalid jwt header encoding")
	}
	var hdr jwtHeader
	if err := json.Unmarshal(hdrBytes, &hdr); err != nil {
		return "", errors.New("invalid jwt header json")
	}
	if hdr.Alg != "RS256" {
		return "", fmt.Errorf("unsupported jwt alg: %s", hdr.Alg)
	}
	if hdr.Kid == "" {
		return "", errors.New("missing jwt kid")
	}

	payloadBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return "", errors.New("invalid jwt payload encoding")
	}
	sigBytes, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return "", errors.New("invalid jwt signature encoding")
	}

	pubKey, err := v.getKey(ctx, hdr.Kid)
	if err != nil {
		return "", err
	}

	signingInput := parts[0] + "." + parts[1]
	digest := sha256.Sum256([]byte(signingInput))
	if err := rsa.VerifyPKCS1v15(pubKey, crypto.SHA256, digest[:], sigBytes); err != nil {
		return "", errors.New("invalid jwt signature")
	}

	var claims cfClaims
	if err := json.Unmarshal(payloadBytes, &claims); err != nil {
		return "", errors.New("invalid jwt claims json")
	}

	now := v.now().Unix()
	if claims.Exp <= 0 || now >= claims.Exp {
		return "", errors.New("jwt expired")
	}
	if claims.Nbf > 0 && now < claims.Nbf {
		return "", errors.New("jwt not yet valid")
	}
	if strings.TrimRight(claims.Iss, "/") != v.issuer {
		return "", fmt.Errorf("invalid jwt issuer: %s", claims.Iss)
	}
	if !claims.Aud.contains(v.aud) {
		return "", errors.New("invalid jwt audience")
	}
	email := strings.ToLower(strings.TrimSpace(claims.Email))
	if email == "" {
		return "", errors.New("jwt missing email claim")
	}
	return email, nil
}

func (v *cfVerifier) getKey(ctx context.Context, kid string) (*rsa.PublicKey, error) {
	now := v.now()

	v.mu.RLock()
	if now.Sub(v.fetchedAt) < cfCacheTTL {
		if k, ok := v.keys[kid]; ok {
			v.mu.RUnlock()
			return k, nil
		}
	}
	v.mu.RUnlock()

	if err := v.refreshKeys(ctx, kid); err != nil {
		return nil, err
	}

	v.mu.RLock()
	k, ok := v.keys[kid]
	v.mu.RUnlock()
	if !ok {
		return nil, fmt.Errorf("unknown jwks kid: %s", kid)
	}
	return k, nil
}

func (v *cfVerifier) refreshKeys(ctx context.Context, wantKid string) error {
	v.mu.Lock()
	defer v.mu.Unlock()

	now := v.now()
	if now.Sub(v.fetchedAt) < cfCacheTTL {
		if _, ok := v.keys[wantKid]; ok {
			return nil
		}
		// Avoid hammering the certs endpoint on repeated unknown kids.
		if now.Sub(v.lastAttempt) < cfMinRefreshDelay {
			return fmt.Errorf("unknown jwks kid: %s", wantKid)
		}
	}
	v.lastAttempt = now

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, v.certsURL, nil)
	if err != nil {
		return err
	}
	resp, err := v.client.Do(req)
	if err != nil {
		return fmt.Errorf("fetch cloudflare certs: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("fetch cloudflare certs: status %d", resp.StatusCode)
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return fmt.Errorf("read cloudflare certs: %w", err)
	}

	var jwks struct {
		Keys []struct {
			Kid string `json:"kid"`
			Kty string `json:"kty"`
			N   string `json:"n"`
			E   string `json:"e"`
		} `json:"keys"`
	}
	if err := json.Unmarshal(body, &jwks); err != nil {
		return fmt.Errorf("parse cloudflare jwks: %w", err)
	}

	parsed := make(map[string]*rsa.PublicKey, len(jwks.Keys))
	for _, k := range jwks.Keys {
		if k.Kty != "RSA" || k.Kid == "" || k.N == "" || k.E == "" {
			continue
		}
		pub, err := jwkToRSA(k.N, k.E)
		if err != nil {
			continue
		}
		parsed[k.Kid] = pub
	}
	if len(parsed) == 0 {
		return errors.New("cloudflare jwks returned no usable RSA keys")
	}

	v.keys = parsed
	v.fetchedAt = now
	return nil
}

func jwkToRSA(nB64, eB64 string) (*rsa.PublicKey, error) {
	nBytes, err := base64.RawURLEncoding.DecodeString(nB64)
	if err != nil {
		return nil, err
	}
	eBytes, err := base64.RawURLEncoding.DecodeString(eB64)
	if err != nil {
		return nil, err
	}
	n := new(big.Int).SetBytes(nBytes)
	eBig := new(big.Int).SetBytes(eBytes)
	if !eBig.IsInt64() || eBig.Int64() <= 1 || n.BitLen() < 1024 {
		return nil, errors.New("invalid rsa public key")
	}
	return &rsa.PublicKey{N: n, E: int(eBig.Int64())}, nil
}
