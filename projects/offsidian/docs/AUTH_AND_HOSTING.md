# Auth & Devbox Hosting Guide

`offsidian` binds to `127.0.0.1:8087` by default and fails closed: if you bind to a non-loopback address or enable `--trust-proxy` without configuring an auth method (and without `--insecure-no-auth`), `offsidian` refuses to start.

## 1. Install `offsidian` as a systemd user service on `devbox`

Build and install the static binary:

```bash
npm --prefix web install && npm --prefix web run build
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o bin/offsidian ./cmd/offsidian
install -Dm755 bin/offsidian ~/.local/bin/offsidian
```

Create a private environment file (`chmod 600`):

```bash
mkdir -p ~/.config/offsidian ~/.config/systemd/user
cat > ~/.config/offsidian/env <<'EOF'
OFFSIDIAN_ADDR=127.0.0.1:8087
OFFSIDIAN_VAULT=~/vault
OFFSIDIAN_ALLOWED_EMAILS=rudyorre@gmail.com
OFFSIDIAN_TRUST_PROXY=true
# Generate with: openssl rand -hex 32
OFFSIDIAN_SESSION_SECRET=replace-with-32-byte-random-hex
# Add one or more auth methods below (Option A, B, or PIN).
EOF
chmod 600 ~/.config/offsidian/env
```

Install and start the user service:

```bash
cp deploy/offsidian.service.tmpl ~/.config/systemd/user/offsidian.service
systemctl --user daemon-reload
systemctl --user enable --now offsidian
loginctl enable-linger "$USER"   # keep running after SSH logout
```

Check logs and liveness:

```bash
journalctl --user -u offsidian -f
curl -s http://127.0.0.1:8087/api/health
```

---

## 2. Option A (Recommended): Cloudflare Tunnel + Cloudflare Access (Google Sign-In, zero Google Cloud setup)

Cloudflare Zero Trust handles Google Sign-In at the edge and injects a signed RS256 `Cf-Access-Jwt-Assertion` header. `offsidian` verifies the JWT signature against Cloudflare's JWKS (`/cdn-cgi/access/certs`), checks `iss`, `aud`, `exp`, `nbf`, and enforces `email` against `OFFSIDIAN_ALLOWED_EMAILS`.

1. **Create a Tunnel** in Cloudflare Zero Trust -> **Networks -> Tunnels**:
   - Point public hostname `vault.yourdomain.com` -> `http://127.0.0.1:8087`.
   - Install `cloudflared` on `devbox` and run it as a service.
2. **Create a Self-Hosted Access Application** in **Access -> Applications**:
   - Application domain: `vault.yourdomain.com`.
   - Identity provider: **Google** (or One-time PIN; Cloudflare's built-in Google IdP requires no custom Google Cloud OAuth app).
   - Policy: **Allow** -> **Emails** -> `rudyorre@gmail.com`.
   - Copy the **Application Audience (AUD) Tag** from the application's Overview tab and your **Team Domain** (e.g. `myteam.cloudflareaccess.com`).
3. **Add to `~/.config/offsidian/env`** and restart:

```bash
OFFSIDIAN_TRUST_PROXY=true
OFFSIDIAN_CF_ACCESS_TEAM_DOMAIN=myteam.cloudflareaccess.com
OFFSIDIAN_CF_ACCESS_AUD=<your-aud-tag>
```

```bash
systemctl --user restart offsidian
```

No inbound ports need to be opened on `devbox`.

---

## 3. Option B: Direct Google OAuth 2.0 (OIDC + PKCE)

Use this if you expose `offsidian` behind any HTTPS reverse proxy (Cloudflare Tunnel without Access, Caddy, nginx, or Tailscale Funnel) and want `offsidian` itself to handle Google Sign-In.

1. In [Google Cloud Console](https://console.cloud.google.com/apis/credentials):
   - Configure **OAuth consent screen** (External -> Testing, add `rudyorre@gmail.com` as a test user; no app verification needed for personal use).
   - Create **Credentials -> OAuth client ID -> Web application**.
   - Add Authorized redirect URI:
     ```text
     https://vault.yourdomain.com/api/auth/google/callback
     ```
2. **Add to `~/.config/offsidian/env`** and restart:

```bash
OFFSIDIAN_TRUST_PROXY=true
OFFSIDIAN_PUBLIC_URL=https://vault.yourdomain.com
OFFSIDIAN_GOOGLE_CLIENT_ID=<client-id>.apps.googleusercontent.com
OFFSIDIAN_GOOGLE_CLIENT_SECRET=<client-secret>
OFFSIDIAN_ALLOWED_EMAILS=rudyorre@gmail.com
```

`offsidian` uses Authorization Code + PKCE (`S256`) + signed `HttpOnly` state cookie, verifies `email_verified=true` and `OFFSIDIAN_ALLOWED_EMAILS`, and issues an HMAC-SHA256 signed `HttpOnly; SameSite=Lax; Secure` session cookie.

---

## 4. Option C: Tailscale Funnel (Public HTTPS) or Tailscale Serve (Tailnet-only)

### Tailscale Funnel (public internet — auth REQUIRED)

Never use `--insecure-no-auth` with Funnel. Configure Option B (Direct Google OAuth) and/or Passcode/PIN first:

```bash
# In ~/.config/offsidian/env:
# OFFSIDIAN_TRUST_PROXY=true
# OFFSIDIAN_PUBLIC_URL=https://devbox.<tailnet>.ts.net
# (+ OFFSIDIAN_GOOGLE_CLIENT_ID/SECRET and/or OFFSIDIAN_PIN_HASH)

tailscale funnel --bg 8087
```

### Tailscale Serve (private tailnet only)

If you only access `offsidian` from devices logged into your tailnet:

```bash
tailscale serve --bg 8087
```

Even on Tailscale Serve, keeping `OFFSIDIAN_PIN_HASH` enabled is recommended; only pass `OFFSIDIAN_INSECURE_NO_AUTH=true` if you explicitly want zero login prompts inside your tailnet.

---

## 5. Passcode / PIN Mode (Standalone or Backup)

Generate an scrypt hash (never store plaintext PINs in config files):

```bash
~/.local/bin/offsidian hash-pin
# Enter PIN: ...
# Outputs: scrypt$32768$8$1$<salt>$<key>
```

Add the hash to `~/.config/offsidian/env` (quote it if your shell evaluates `$`, though systemd `EnvironmentFile` does not expand `$` inside values):

```bash
OFFSIDIAN_PIN_HASH=scrypt$32768$8$1$...
```

- Constant-time scrypt verification (`N=32768, r=8, p=1`).
- Per-IP and global rate limiting: 5 consecutive failures trigger exponential backoff (`429 Too Many Requests` starting at 60s).
- Can be combined with Google OAuth or Cloudflare Access (the login screen only shows methods enabled on the server).

---

## 6. Environment Variable Reference

| Env Var | Flag | Default | Purpose |
| --- | --- | --- | --- |
| `OFFSIDIAN_ADDR` | `--addr` | `127.0.0.1:8087` | Listen host:port |
| `OFFSIDIAN_VAULT` | `--vault` | *(required)* | Path to Obsidian vault directory |
| `OFFSIDIAN_ALLOWED_EMAILS` | `--allowed-emails` | `rudyorre@gmail.com` | Comma-separated email allowlist |
| `OFFSIDIAN_PUBLIC_URL` | `--public-url` | *(empty)* | Base HTTPS URL for OAuth callback derivation |
| `OFFSIDIAN_GOOGLE_CLIENT_ID` | `--google-client-id` | *(empty)* | Google OAuth client ID |
| `OFFSIDIAN_GOOGLE_CLIENT_SECRET` | `--google-client-secret` | *(empty)* | Google OAuth client secret |
| `OFFSIDIAN_GOOGLE_REDIRECT_URL` | `--google-redirect-url` | `<public-url>/api/auth/google/callback` | Explicit OAuth redirect URI |
| `OFFSIDIAN_CF_ACCESS_TEAM_DOMAIN` | `--cf-access-team-domain` | *(empty)* | Cloudflare Access team domain |
| `OFFSIDIAN_CF_ACCESS_AUD` | `--cf-access-aud` | *(empty)* | Cloudflare Access Application AUD tag |
| `OFFSIDIAN_PIN_HASH` | `--pin-hash` | *(empty)* | scrypt PIN hash from `offsidian hash-pin` |
| `OFFSIDIAN_PIN` | `--pin` | *(empty)* | Dev-only plaintext PIN (hashed in memory) |
| `OFFSIDIAN_SESSION_SECRET` | `--session-secret` | *(ephemeral random)* | Persistent HMAC key for session cookies |
| `OFFSIDIAN_TRUST_PROXY` | `--trust-proxy` | `false` | Trust `X-Forwarded-*` and `CF-Connecting-IP` |
| `OFFSIDIAN_INSECURE_NO_AUTH` | `--insecure-no-auth` | `false` | Opt-in no-auth override (dev/tailnet only) |

## 7. Security Notes

- Keep `~/.config/offsidian/env` readable only by your user (`chmod 600`).
- Always set `OFFSIDIAN_SESSION_SECRET` in production so sessions survive restarts.
- `POST /api/git/sync` automatically excludes `.trash/` and any `.obsidian/workspace*.json` (including nested sub-vaults like `Projects/.obsidian` and `Work/.obsidian`) from commits.
- SVG assets are served with `Content-Security-Policy: sandbox` and all responses carry `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: same-origin`.
