# offsidian

Minimal, Obsidian-compatible vault server and web editor designed for self-hosting on `devbox` with a Git-backed Obsidian vault.

- Single static Go binary (`CGO_ENABLED=0`) with an embedded CodeMirror 6 web editor.
- Works directly on a standard Obsidian vault folder (`~/vault`) with zero lock-in and Git sync support.
- Secure non-Tailnet access via Google Sign-In (direct OIDC or Cloudflare Access JWT) and/or rate-limited Passcode/PIN.

## Docs

- [API Contract](docs/API_CONTRACT.md)
- [Obsidian Format & Compatibility Spec](docs/OBSIDIAN_SPEC.md)
- [Self-Hosted Alternatives Comparison](docs/ALTERNATIVES.md)
- [Auth & Devbox Hosting Guide](docs/AUTH_AND_HOSTING.md)

## Quick Start

```bash
npm --prefix web install && npm --prefix web run build
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o bin/offsidian ./cmd/offsidian

# Generate a PIN hash (or configure Google OAuth / Cloudflare Access — see docs/AUTH_AND_HOSTING.md)
PIN_HASH=$(./bin/offsidian hash-pin <<< "your-passcode")
OFFSIDIAN_PIN_HASH="$PIN_HASH" ./bin/offsidian serve --vault ~/vault --addr 127.0.0.1:8087
```
