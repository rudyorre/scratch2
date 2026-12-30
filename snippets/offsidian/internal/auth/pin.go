package auth

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"fmt"
	"math"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/scrypt"
)

const (
	scryptN      = 32768
	scryptR      = 8
	scryptP      = 1
	scryptKeyLen = 32
	scryptSaltLn = 16
)

// HashPIN hashes a plaintext passcode/PIN with scrypt and a random 16-byte salt.
// Output format: scrypt$N$r$p$<base64-salt>$<base64-key>.
func HashPIN(pin string) (string, error) {
	if len(pin) == 0 {
		return "", fmt.Errorf("pin cannot be empty")
	}
	salt := make([]byte, scryptSaltLn)
	if _, err := rand.Read(salt); err != nil {
		return "", fmt.Errorf("generate salt: %w", err)
	}
	dk, err := scrypt.Key([]byte(pin), salt, scryptN, scryptR, scryptP, scryptKeyLen)
	if err != nil {
		return "", fmt.Errorf("derive scrypt key: %w", err)
	}
	return fmt.Sprintf("scrypt$%d$%d$%d$%s$%s",
		scryptN, scryptR, scryptP,
		base64.RawStdEncoding.EncodeToString(salt),
		base64.RawStdEncoding.EncodeToString(dk),
	), nil
}

// VerifyPIN performs constant-time verification of pin against an encoded scrypt hash.
func VerifyPIN(pin, encoded string) bool {
	parts := strings.Split(encoded, "$")
	if len(parts) != 6 || parts[0] != "scrypt" {
		return false
	}
	n, err1 := strconv.Atoi(parts[1])
	r, err2 := strconv.Atoi(parts[2])
	p, err3 := strconv.Atoi(parts[3])
	if err1 != nil || err2 != nil || err3 != nil {
		return false
	}
	// Bound parameters defensively to prevent CPU/memory DoS on malformed hashes.
	if n < 1024 || n > 1<<20 || (n&(n-1)) != 0 || r < 1 || r > 64 || p < 1 || p > 16 {
		return false
	}
	salt, err := base64.RawStdEncoding.DecodeString(parts[4])
	if err != nil || len(salt) < 8 {
		return false
	}
	expected, err := base64.RawStdEncoding.DecodeString(parts[5])
	if err != nil || len(expected) < 16 || len(expected) > 128 {
		return false
	}
	dk, err := scrypt.Key([]byte(pin), salt, n, r, p, len(expected))
	if err != nil {
		return false
	}
	return subtle.ConstantTimeCompare(dk, expected) == 1
}

type failBucket struct {
	failures    int
	lockedUntil time.Time
	lastSeen    time.Time
}

// pinRateLimiter enforces per-IP and global exponential backoff after 5 consecutive failures.
type pinRateLimiter struct {
	mu           sync.Mutex
	now          func() time.Time
	maxFailures  int
	baseBackoff  time.Duration
	maxBackoff   time.Duration
	perIP        map[string]*failBucket
	globalBucket failBucket
}

func newPinRateLimiter(nowFn func() time.Time) *pinRateLimiter {
	if nowFn == nil {
		nowFn = time.Now
	}
	return &pinRateLimiter{
		now:         nowFn,
		maxFailures: 5,
		baseBackoff: 60 * time.Second,
		maxBackoff:  3600 * time.Second,
		perIP:       make(map[string]*failBucket),
	}
}

// Allow reports whether an attempt from ip is permitted right now, or the Retry-After seconds.
func (rl *pinRateLimiter) Allow(ip string) (bool, int) {
	rl.mu.Lock()
	defer rl.mu.Unlock()

	now := rl.now()
	var wait time.Duration

	if b, ok := rl.perIP[ip]; ok && now.Before(b.lockedUntil) {
		wait = b.lockedUntil.Sub(now)
	}
	if now.Before(rl.globalBucket.lockedUntil) {
		if gw := rl.globalBucket.lockedUntil.Sub(now); gw > wait {
			wait = gw
		}
	}
	if wait > 0 {
		secs := int(math.Ceil(wait.Seconds()))
		if secs < 1 {
			secs = 1
		}
		return false, secs
	}
	return true, 0
}

// RecordFailure records a failed PIN attempt for both the client IP and global limiter.
func (rl *pinRateLimiter) RecordFailure(ip string) {
	rl.mu.Lock()
	defer rl.mu.Unlock()

	now := rl.now()
	if len(rl.perIP) > 1024 {
		rl.pruneLocked(now)
	}

	b, ok := rl.perIP[ip]
	if !ok {
		b = &failBucket{}
		rl.perIP[ip] = b
	}
	rl.bumpLocked(b, now)
	rl.bumpLocked(&rl.globalBucket, now)
}

func (rl *pinRateLimiter) bumpLocked(b *failBucket, now time.Time) {
	// Reset stale failure streak after an hour of inactivity.
	if !b.lastSeen.IsZero() && now.Sub(b.lastSeen) > time.Hour && !now.Before(b.lockedUntil) {
		b.failures = 0
	}
	b.failures++
	b.lastSeen = now
	if b.failures >= rl.maxFailures {
		shift := min(b.failures-rl.maxFailures, 10)
		backoff := rl.baseBackoff * (1 << shift)
		if backoff > rl.maxBackoff {
			backoff = rl.maxBackoff
		}
		b.lockedUntil = now.Add(backoff)
	}
}

// RecordSuccess clears failure state for ip and resets global lockout streak.
func (rl *pinRateLimiter) RecordSuccess(ip string) {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	delete(rl.perIP, ip)
	rl.globalBucket = failBucket{}
}

func (rl *pinRateLimiter) pruneLocked(now time.Time) {
	for ip, b := range rl.perIP {
		if now.Sub(b.lastSeen) > time.Hour && !now.Before(b.lockedUntil) {
			delete(rl.perIP, ip)
		}
	}
}
