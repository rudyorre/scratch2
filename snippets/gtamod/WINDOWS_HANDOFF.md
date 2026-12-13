# Windows Handoff & Live Verification Checklist

This tool (`snippets/gtamod`) was designed, built, and verified with unit/integration tests on Linux (and type-checked against `x86_64-pc-windows-msvc`), then handed off to a Windows Antigravity session for live end-to-end verification against a real Steam + Rockstar Games Launcher GTA V Legacy installation.

## Context & Locked Decisions

- **Language:** Rust (`snippets/gtamod/`, standalone native `gtamod.exe`, zero runtime dependencies).
- **Target game:** **GTA V Legacy** only (Steam App ID `271590`, `GTA5.exe`) on **Windows**. Story Mode only (no GTA Online on Legacy; Enhanced `3240220` stays untouched).
- **Target mods:**
  - Script/ASI mods: **ScriptHookV**, **ScriptHookVDotNet v3 (nightly)**, **Chaos Mod V**
  - OpenIV `mods/` folder support: one-time `.oiv` install (e.g., JulioNIB's Superman mod) captured via `gtamod capture-mods <name>` and toggled via zero-Admin NTFS junctions.
  - Custom vibe-coded C# mods (`gtamod new-mod` + `gtamod dev`).
- **Non-goals (intentionally skipped):** No OpenIV/`.rpf`/`.oiv` reimplementation, no GUI, no mod-site web scraping, no DRM bypass/cracks.

## Step-by-Step Windows Verification Checklist

Run these checks in order on Windows and fix any platform quirks discovered:

### 1. Native Build & Tests
```powershell
cd snippets\gtamod
cargo test
cargo clippy --all-targets -- -D warnings
cargo build --release
```
Confirm all tests pass natively on Windows (especially `junction` creation/deletion without Administrator privileges!).

### 2. Steam Discovery & Real PE Version Parsing
```powershell
mkdir C:\gta-mods
cd C:\gta-mods
..\path\to\gtamod.exe init
..\path\to\gtamod.exe doctor
```
- Verify `gtamod init` auto-finds Steam via Windows Registry (`HKCU\Software\Valve\Steam\SteamPath`) and locates GTA V Legacy across `libraryfolders.vdf`.
- Verify `gtamod doctor` prints the exact `GTA5.exe` PE version matching Windows Explorer → Properties → Details → File Version (e.g., `1.0.3411.0`) and finds `appmanifest_271590.acf`.
- **Check `pelite` version field order:** In `src/pe.rs`, confirm `Major.Minor.Patch.Build` matches Explorer's `a.b.c.d` (specifically verify `Patch` vs `Build` aren't swapped on the real `GTA5.exe`!).

### 3. Version Pinning & Steam Manifest Lock
```powershell
gtamod pin save --lock
gtamod pin list
gtamod doctor
```
- Verify snapshot files exist under `.gtamod\pins\<version>\` (`GTA5.exe`, `PlayGTAV.exe`, `update\update.rpf`, `update\update2.rpf` if present) and total ~1–3 GB.
- Verify `appmanifest_271590.acf` is marked Read-Only.
- Test `gtamod pin restore` (while GTA V & RGL are closed) succeeds and leaves `GTA5.exe` identical.

### 4. Critical Live Spike: Steam + Rockstar Games Launcher Launch Behavior
Verify how Steam + RGL behave on this exact machine with our launch flags:
1. Check RGL Settings → uncheck **Enable BattlEye** (note whether `-nobattleye` via `steam.exe -applaunch 271590 -nobattleye` alone disables BattlEye or if RGL's checkbox / `commandline.txt` is also needed).
2. Test `gtamod launch --dry-run`, then live `gtamod launch` (online, no mods yet, then with ScriptHookV + Chaos Mod V).
   - **Watch out for:** Does `steam.exe -applaunch 271590 -nobattleye` forward `-nobattleye` and `-scOfflineOnly` through RGL to `GTA5.exe`? If Steam drops flags or opens a confirmation dialog ("Attempting to launch with optional parameters"), update `src/platform.rs` / `src/sync.rs` to also manage a tracked `commandline.txt` in `<GTA5_DIR>` (or document setting Steam Launch Options once).
3. Test offline launch (`gtamod offline on --dry-run`, then elevated `gtamod offline on` + `gtamod launch --offline`):
   - Verify actual Rockstar Games Launcher install path (`C:\Program Files\Rockstar Games\Launcher\Launcher.exe`) matches `src/platform.rs::offline_firewall_rules`.
   - Confirm whether RGL boots with cached offline token when blocked via firewall + `-scOfflineOnly`.
   - Clean up after test: `gtamod offline off`.
4. Add `gtamod.exe` as a **Non-Steam Game** in Steam (`Start In: C:\gta-mods`, `Launch Options: launch chaos`) and confirm launching from Steam works cleanly.

### 5. Mod Ingestion, OpenIV `mods/` Junctions & Safe Unmount
1. Download real archives:
   - ScriptHookV (`dev-c.com`) → `gtamod add scripthookv <zip>` (verify `bin/` auto-unwrap works!)
   - ScriptHookVDotNet v3 nightly (GitHub) → `gtamod add shvdn <zip>`
   - Chaos Mod V (GitHub / GTA5-Mods) → `gtamod add chaos-mod <zip>`
2. Add them to a profile in `gtamod.toml`, run `gtamod sync chaos`, verify `chaosmod/` is an NTFS junction (`dir /AL` in `<GTA5_DIR>`), and verify `ScriptHookVDotNet.ini` gets `ReloadKeyBinding=Insert`.
3. Test OpenIV `mods/` support:
   - Create/install a test OpenIV `mods/` folder (or JulioNIB Superman `.oiv` + `OpenIV.asi`), run `gtamod capture-mods superman-rpf`, enable it in a profile, `gtamod sync`, confirm GTA V loads `mods/` transparently via the NTFS junction (`OpenIV.asi` + `dinput8.dll`).
   - Run `gtamod sync vanilla` and confirm `<GTA5_DIR>\mods` junction is removed while `C:\gta-mods\mods\superman-rpf\mods\` is **100% untouched**!

### 6. Vibe-Coding C# Mod Loop (`new-mod` + `dev`)
1. Confirm `dotnet --version` is installed (any modern .NET 8/9 SDK; `Microsoft.NETFramework.ReferenceAssemblies.net48` handles `net48` without needing the standalone 4.8 Targeting Pack).
2. Run:
   ```powershell
   gtamod new-mod hello-gtav
   gtamod dev hello-gtav
   ```
3. Verify `dotnet watch build` compiles cleanly against `ScriptHookVDotNet3` `3.6.0` (fix any NuGet/API discrepancy in `templates/Mod.cs.tmpl` if SHVDN nightly differs from `3.6.0`!) and deploys `HelloGtav.dll` into `<GTA5_DIR>\scripts\`.
4. With GTA V running (borderless windowed), press **`Insert`**, verify the toast notification `"HelloGtav loaded. Press F9 to toggle."` appears in-game and `ScriptHookVDotNet.log` streams into the `gtamod dev` terminal.

## Known Areas to Refine on Windows (if needed)

- **`commandline.txt` fallback:** If `steam.exe -applaunch 271590 <args>` triggers Steam's "Allow game launch with custom arguments?" popup every time, managing a tracked `commandline.txt` in `<GTA5_DIR>` (or launching via `steam://rungameid/271590` with `commandline.txt`) will make Steam launches 1-click.
- **SHVDN Nightly NuGet:** If Rudy uses SHVDN v3.7+ nightly DLLs at runtime and hits any API differences with NuGet `3.6.0`, the `.csproj` template can optionally reference the local `ScriptHookVDotNet3.dll` from `mods\shvdn\` instead of NuGet `3.6.0`.
