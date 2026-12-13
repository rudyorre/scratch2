# gtamod

A small Windows-focused CLI tool for **GTA V Legacy (Steam App ID `271590`)** single-player modding:

1. **Version Pinning & Preflight Guard** — Snapshots the ~1–3 GB mutable core (`GTA5.exe`, `PlayGTAV.exe`, `update/update*.rpf`) with SHA-256 verification, parses `GTA5.exe` PE file versions natively, locks Steam's `appmanifest_271590.acf` read-only, and refuses to launch into a ScriptHookV crash if an update drifted the game binary.
2. **Declarative Profiles & Zero-Copy Mounting (incl. OpenIV `mods/`)** — Keeps mods in your own workspace directory, checks for case-insensitive file collisions and unmanaged game files before touching disk, mounts single-owner asset trees (like multi-GB OpenIV `mods/` or `chaosmod/`) via zero-Admin NTFS junctions, hardlinks/copies script files, and switches cleanly between profiles or `vanilla`.
3. **C# Mod Vibe-Coding Loop** — Scaffolds `.NET Framework 4.8` **ScriptHookVDotNet v3** projects (with an LLM-friendly `AGENTS.md` cheat sheet that avoids v2 API hallucinations), configures `ReloadKeyBinding=Insert`, and runs `dotnet watch build` alongside a live `ScriptHookVDotNet.log` tailer for ~1-second in-game hot reloads.

## Build

```powershell
cargo build --release
# Binary: target\release\gtamod.exe
```

## Quick Start (Windows)

```powershell
# 1. Create a mod workspace (auto-detects Steam + GTA V Legacy)
mkdir C:\gta-mods
cd C:\gta-mods
gtamod init

# 2. Snapshot your current working GTA V Legacy binaries and lock Steam manifest
gtamod pin save --lock

# 3. Ingest downloaded frameworks & mods (local .zip or folder)
gtamod add scripthookv C:\Users\you\Downloads\ScriptHookV_1.0.xxxx.0.zip
gtamod add shvdn       C:\Users\you\Downloads\ScriptHookVDotNet-v3-nightly.zip
gtamod add chaos-mod   C:\Users\you\Downloads\ChaosModV.zip

# 4. (Optional) Capture an OpenIV-created <GTA5_DIR>\mods\ folder (e.g., Superman .oiv)
gtamod capture-mods superman-rpf
```

Define composable profiles in `gtamod.toml`:

```toml
[game]
dir = "C:\\Program Files (x86)\\Steam\\steamapps\\common\\Grand Theft Auto V"
pinned_version = "1.0.3411.0"
default_profile = "chaos"
reload_key = "Insert"

[profiles.chaos]
enable = ["scripthookv", "chaos-mod"]

[profiles.playground]
enable = ["scripthookv", "shvdn", "chaos-mod", "superman-rpf", "my-superpowers"]
```

Then check and launch:

```powershell
gtamod doctor
gtamod sync chaos --dry-run
gtamod launch chaos            # launches with -nobattleye via Steam
gtamod sync vanilla            # cleanly unmounts all managed mods & junctions
```

### Launching from Steam

Add `gtamod.exe` as a **Non-Steam Game** in Steam:
- **Target:** `C:\path\to\gtamod.exe`
- **Start In:** `C:\gta-mods`
- **Launch Options:** `launch playground` (or `launch chaos --offline`)

### Riding Out a GTA V Patch

If Rockstar pushes a patch before ScriptHookV updates:

```powershell
gtamod pin restore             # if Steam already updated the files
gtamod offline on              # run in elevated terminal to block RGL/GTA5 outbound
gtamod launch chaos --offline  # passes -nobattleye -scOfflineOnly
```

Once ScriptHookV updates (or when Rockstar's offline token expires):

```powershell
gtamod offline off
gtamod pin unlock
# Let Steam update GTA V Legacy, replace scripthookv with the new zip, then:
gtamod pin save --lock
```

### Vibe-Coding Your Own C# Mods

```powershell
gtamod new-mod super-jump          # add --lemonui for in-game menus
# Add "super-jump" to a profile in gtamod.toml, sync, launch GTA V (borderless windowed), then:
gtamod dev super-jump              # dotnet watch build + live ScriptHookVDotNet.log tail
```

Save any `.cs` file in `mods\super-jump\src\`, wait ~1 second for build output, then press **`Insert`** in GTA V to hot-reload without restarting the game.

## Commands

| Command | Purpose |
| --- | --- |
| `gtamod init [--game-dir <path>]` | Create `gtamod.toml` workspace and auto-detect GTA V Legacy (`271590`) |
| `gtamod doctor` | Verify PE version, pin match, Steam manifest lock, frameworks, `mods/` state |
| `gtamod pin save [--lock]` | Snapshot `GTA5.exe`, `PlayGTAV.exe`, `update*.rpf` + SHA-256 manifest |
| `gtamod pin list` | Show saved version snapshots |
| `gtamod pin restore [version]` | Verify checksums and restore pinned core files |
| `gtamod pin lock \| unlock` | Toggle read-only lock on `appmanifest_271590.acf` |
| `gtamod offline on \| off \| status` | Toggle Windows Firewall outbound block rules for GTA5 + RGL |
| `gtamod add <name> <zip-or-dir>` | Safely ingest a mod archive/folder (zip-slip safe, smart layout unwrap) |
| `gtamod capture-mods <name>` | Move an OpenIV `<GTA5_DIR>\mods\` folder into a toggleable profile package |
| `gtamod sync <profile\|vanilla>` | Mount a profile (or unmount all managed mods with `vanilla`) |
| `gtamod launch [profile]` | Version preflight + sync + launch with `-nobattleye` |
| `gtamod new-mod <name> [--lemonui]` | Scaffold a `net48` SHVDN3 C# mod project + `AGENTS.md` |
| `gtamod dev <name>` | `dotnet watch build` + live `ScriptHookVDotNet.log` tailer |

## Windows Verification Status

Core logic, PE version parsing, VDF/ACF parsing, pinning/restoring, zip-slip protection, profile conflict checks, junction/symlink isolation, and mod scaffolding are verified by unit and integration tests on Linux, and type-checked against `x86_64-pc-windows-msvc`. See [`WINDOWS_HANDOFF.md`](WINDOWS_HANDOFF.md) for the live Windows verification checklist (Steam/RGL launch, NTFS junctions, and `.NET` mod build).
