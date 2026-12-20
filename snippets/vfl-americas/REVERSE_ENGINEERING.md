# Reverse Engineering Notes (`valorantfantasyleague.net`)

This document records the static and empirical analysis of [valorantfantasyleague.net](https://www.valorantfantasyleague.net/) (VFL) performed with **REA (`rea-agents` v7.2.0 / `morluto/rea`)** and mathematically cross-verified against live VFL event scores and VLR.gg match pages.

## 1. REA Static Analysis Summary

We captured all 24 Next.js static chunks listed in VFL's `_buildManifest.js` (`buildId: pnPonE5lSUpqmJEUwG-Pa`, 1,410,251 bytes) and ran REA's static JavaScript reconstruction (`npx rea-agents@latest analyze-javascript-application`):

- **Full-bundle Evidence (`vfl-evidence.json`)**: 24 JS files parsed, 251,611 AST nodes, 313 webpack modules, 938 findings, 0 parse failures (`root_artifact_sha256: 896f449d7ef121d5da0073356367e9a854b3775f34009d163e87273cc94e0495`).
- **Focused App-Logic Evidence (`vfl-app-evidence.json`)**: 14 first-party page/app chunks (`pages/rules`, `pages/leaderboard`, `pages/fixtures`, `pages/team/*`, `101`, `136`, `326`, `356`, `584`), 0 truncation, 54,489 AST nodes, 542 findings, 48 semantic `request` relations, 16 static `endpoint` nodes, and 1 `local-storage` node (`vfl-auth-token`).

### Key Discovered Backend Endpoints (`https://api.valorantfantasyleague.net`)
- `GET /api/Event/currentevent`, `/api/Event/allevents`, `/api/Event/event?eventId=<id>`
- `GET /api/Player/allplayers?eventId=<id>`
- `GET /api/Matches/schedule?eventId=<id>&gameweek=<gw>`
- `GET /api/Leaderboard/total`, `/api/Leaderboard/gameweek`
- `POST /api/fantasyteam/team/manage` (authenticated via `Bearer vfl-auth-token`)

### Key Client-Side Modules Extracted
- **Chunk `101` (module `4089`)**: Squad validation (`maxPlayersInTeam`, `startingPlayers`, `benchPlayers`, `wildcardCount`, per-role counts, `iglPlayers`, `maxBudget`, duplicate check).
- **Chunk `pages/_app` (module `9542`)**: Team GW point summation (`isStarter` sum + `isIgl` added a second time => exact `2×` multiplier for both positive and negative points).
- **Chunk `356`**: Player analytics formulas:
  - `avgPoints = mean(history.totalPoints)`
  - `consistency = len < 2 ? 1 : max(0, 1 - variance(totals) / 100)` (displayed on 0–10 scale)
  - `valueRating = avg == 0 ? 0 : clamp(1, 10, (avg / price) * 7.5)`
  - `overallRating = clamp(1, 10, round((0.60 * min(1, avg/16) + 0.35 * valComp + 0.05 * consistency) * 100) / 10)`

## 2. Exact Scoring Algorithm & Mathematical Proofs

All scoring rules from `eventRules` were cross-checked against 8+ real VCT 2026 Stage 2 matches on `vlr.gg` (overview + `?tab=performance`) to resolve every rulebook ambiguity:

1. **Per-Map Kill Points (`killPoints`)**:
   - `0` kills: `-3`
   - `1–4` kills: `-1`
   - `5–9` kills: `0`
   - `10+` kills: `floor((kills - 5) / 5)` (e.g. `10–14 = +1`, `15–19 = +2`, `20–24 = +3`)
   - **Multi-kills (added to `killPoints`)**: `4K = +1`, `5K = +3`, `6K = +5`, `7K = +10`.
2. **Map & Series Points (`mapPoints`)**:
   - **Proved mutually exclusive margin tiers** via `100T vs KRÜ` (Stage 2 GW2, `13–0` and `13–10`, `2–0` series):
     - `100T` recorded `mapPoints = 9` = `(+1 win + +5 for 13–0) + (+1 win) + (+2 for 2–0 sweep)`.
     - `KRÜ` recorded `mapPoints = -5` = `(-5 for 0–13) + (0 for 10–13)` — proving `0–13` does **not** stack with `-1` for a 10+ round loss, and `13–0` does **not** stack with `+2` for a 10+ round win.
   - **Proved `2–0` sweep bonus is applied once (`+2`), not doubled**, via `NRG vs EG` (`13–1`, `13–7` => `(+1+2) + (+1+1) + 2 = 7`) and `NV vs EG` (`13–4`, `13–9` => `(+1+1) + (+1) + 2 = 5`).
   - Bo5 series bonuses: `3–0 = +4`, `3–1 = +1`.
3. **VLR Rating Bonus (`bonusPoints`)**:
   - **Top 3 in match by average VLR rating**: `#1 = +3`, `#2 = +2`, `#3 = +1`.
   - **Tiebreaker proved** via `NRG vs MIBR` (GW1): `keiko` (`1.18`, ACS `227`) received `#1 (+3)` over `skuba` (`1.18`, ACS `201`) who received `#2 (+2)`.
   - **Proved mutually exclusive rating thresholds** via `TH vs EF` (GW2): `RieNs` (`1.80`, `#1`) recorded `bonusPoints = 5` (`+3` rank + `+2` for `>= 1.75`, not cumulative `1+2`).
     - `>= 2.00`: `+3`, `>= 1.75`: `+2`, `>= 1.50`: `+1`.
4. **Gameweek Cap & Stand-ins**:
   - Players only count their **top `N` match totals** per Gameweek (`N = 2` for the 6-player format).
   - Temporary stand-ins (e.g., `Marved` for `johnqt` on SEN, `eeiu` for `C0M` on FUR) automatically credit points to the missing rostered player on that team.
