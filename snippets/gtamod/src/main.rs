use anyhow::{bail, Result};
use clap::{Parser, Subcommand, ValueEnum};
use gtamod::config::{find_workspace_root, Config, GameConfig, MountState, ProfileSpec};
use gtamod::dev::{run_dev_loop, scaffold_mod};
use gtamod::ingest::{ingest_mod, LayoutMode};
use gtamod::pe::read_pe_version;
use gtamod::pin::{check_version_drift, list_pins, restore_pin, save_pin, VersionStatus};
use gtamod::platform::{query_offline_firewall_active, set_offline_firewall, spawn_game};
use gtamod::steam::{
    discover_gtav_legacy, manifest_path_for_game, parse_app_manifest, set_manifest_locked,
    GTAV_LEGACY_APP_ID,
};
use gtamod::sync::{apply_sync, capture_mods_dir, find_file_ci, plan_sync, PlanAction};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Parser)]
#[command(
    name = "gtamod",
    version,
    about = "Version-pinning launcher, profile manager, and C# mod dev loop for GTA V Legacy (Steam 271590)"
)]
struct Cli {
    /// Explicit path to the gtamod workspace directory (defaults to searching current/parent dirs)
    #[arg(long, global = true)]
    workspace: Option<PathBuf>,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Initialize a gtamod workspace and detect GTA V Legacy
    Init {
        /// Path to the GTA V Legacy install directory (auto-detected via Steam if omitted)
        #[arg(long)]
        game_dir: Option<PathBuf>,
        /// Path to the Steam installation root (optional override)
        #[arg(long)]
        steam_dir: Option<PathBuf>,
    },

    /// Check GTA V version, pin status, Steam manifest lock, frameworks, and profile state
    Doctor,

    /// Snapshot, restore, list, or lock/unlock GTA V Legacy version pins
    Pin {
        #[command(subcommand)]
        action: PinAction,
    },

    /// Toggle Windows Defender Firewall outbound block rules for riding out RGL update windows
    Offline {
        #[command(subcommand)]
        action: OfflineAction,
    },

    /// Ingest a local mod .zip archive or folder into this workspace
    Add {
        /// Short slug for the mod (e.g., scripthookv, shvdn, chaos-mod)
        name: String,
        /// Path to a .zip archive or directory
        source: PathBuf,
        /// Override destination layout inside the mod package
        #[arg(long = "as", value_enum, default_value_t = CliLayout::Auto)]
        layout: CliLayout,
        /// Replace an existing mod with the same name
        #[arg(long)]
        force: bool,
    },

    /// Import an OpenIV-created <GTA5_DIR>/mods/ folder into a toggleable gtamod package
    CaptureMods {
        /// Short slug for the captured mods/ package (e.g., superman-rpf)
        name: String,
    },

    /// Mount a profile into GTA V Legacy (use `vanilla` to unmount all managed mods)
    Sync {
        /// Profile name from gtamod.toml (or `vanilla`)
        profile: String,
        /// Show planned mounts without modifying the game directory
        #[arg(long)]
        dry_run: bool,
    },

    /// Run version preflight, sync profile, and launch GTA V Legacy with -nobattleye
    Launch {
        /// Profile to mount before launching (uses game.default_profile if omitted)
        profile: Option<String>,
        /// Pass -scOfflineOnly to keep Social Club/RGL offline
        #[arg(long)]
        offline: bool,
        /// Proceed even if GTA5.exe version differs from pinned_version
        #[arg(long)]
        allow_drift: bool,
        /// Launch PlayGTAV.exe / GTA5.exe directly instead of via `steam.exe -applaunch 271590`
        #[arg(long)]
        direct: bool,
        /// Run preflight and print the launch command without starting the game
        #[arg(long)]
        dry_run: bool,
    },

    /// Scaffold a C# (.NET Framework 4.8) ScriptHookVDotNet v3 mod project with hot-reload setup
    NewMod {
        /// Slug for the new mod (e.g., super-jump)
        name: String,
        /// Include LemonUI.SHVDN3 NuGet package for in-game menus
        #[arg(long)]
        lemonui: bool,
    },

    /// Run `dotnet watch build` + live ScriptHookVDotNet.log tailer for a C# mod
    Dev {
        /// Mod slug created with `gtamod new-mod`
        name: String,
    },
}

#[derive(Subcommand)]
enum PinAction {
    /// Snapshot GTA5.exe, PlayGTAV.exe, and update*.rpf for the current version
    Save {
        /// Also mark Steam's appmanifest_271590.acf read-only
        #[arg(long)]
        lock: bool,
    },
    /// List saved version pins
    List,
    /// Verify checksums and restore a pinned version into the GTA V directory
    Restore {
        /// Version to restore (defaults to game.pinned_version in gtamod.toml)
        version: Option<String>,
    },
    /// Mark Steam's appmanifest_271590.acf read-only to block Steam auto-updates
    Lock,
    /// Clear read-only on Steam's appmanifest_271590.acf so Steam can update normally
    Unlock,
}

#[derive(Subcommand)]
enum OfflineAction {
    /// Enable outbound firewall block rules for GTA5 + Rockstar Games Launcher (Admin required)
    On {
        /// Print the exact netsh commands without executing them
        #[arg(long)]
        dry_run: bool,
    },
    /// Remove gtamod outbound firewall block rules
    Off {
        /// Print the exact netsh commands without executing them
        #[arg(long)]
        dry_run: bool,
    },
    /// Show whether gtamod offline firewall rules are active
    Status,
}

#[derive(Clone, Copy, ValueEnum)]
enum CliLayout {
    Auto,
    Root,
    Scripts,
    Mods,
}

impl From<CliLayout> for LayoutMode {
    fn from(v: CliLayout) -> Self {
        match v {
            CliLayout::Auto => LayoutMode::Auto,
            CliLayout::Root => LayoutMode::Root,
            CliLayout::Scripts => LayoutMode::Scripts,
            CliLayout::Mods => LayoutMode::Mods,
        }
    }
}

fn main() -> Result<()> {
    let cli = Cli::parse();

    match cli.command {
        Commands::Init {
            game_dir,
            steam_dir,
        } => cmd_init(cli.workspace.as_deref(), game_dir, steam_dir),
        Commands::Doctor => {
            let ws = find_workspace_root(cli.workspace.as_deref())?;
            let cfg = Config::load(&ws)?;
            cmd_doctor(&ws, &cfg)
        }
        Commands::Pin { action } => {
            let ws = find_workspace_root(cli.workspace.as_deref())?;
            let mut cfg = Config::load(&ws)?;
            cmd_pin(&ws, &mut cfg, action)
        }
        Commands::Offline { action } => {
            let ws = find_workspace_root(cli.workspace.as_deref())?;
            let cfg = Config::load(&ws)?;
            cmd_offline(&cfg, action)
        }
        Commands::Add {
            name,
            source,
            layout,
            force,
        } => {
            let ws = find_workspace_root(cli.workspace.as_deref())?;
            let mut cfg = Config::load(&ws)?;
            let rep = ingest_mod(&ws, &mut cfg, &name, &source, layout.into(), force)?;
            println!(
                "Added '{}' ({:?}, layout {:?}, {} files) -> {}",
                rep.mod_name,
                rep.kind,
                rep.layout_used,
                rep.file_count,
                rep.dest_dir.display()
            );
            println!(
                "Add \"{}\" to a profile in gtamod.toml, then run `gtamod sync <profile>`.",
                rep.mod_name
            );
            Ok(())
        }
        Commands::CaptureMods { name } => {
            let ws = find_workspace_root(cli.workspace.as_deref())?;
            let mut cfg = Config::load(&ws)?;
            let rep = capture_mods_dir(&ws, &mut cfg, &name)?;
            println!(
                "Captured OpenIV mods/ ({} files) -> {}",
                rep.file_count,
                rep.dest_mods_dir.display()
            );
            if !rep.has_openiv_asi {
                println!(
                    "Note: OpenIV.asi is not currently in {}. Make sure your profile includes OpenIV.asi + dinput8.dll so GTA V reads mods/.",
                    cfg.game.dir.display()
                );
            }
            println!("Registered '{}' in gtamod.toml.", rep.mod_name);
            Ok(())
        }
        Commands::Sync { profile, dry_run } => {
            let ws = find_workspace_root(cli.workspace.as_deref())?;
            let cfg = Config::load(&ws)?;
            if dry_run {
                let plan = plan_sync(&ws, &cfg, &profile)?;
                println!(
                    "Dry-run sync '{}' (would unmount {} existing entries, apply {} actions):",
                    plan.profile,
                    plan.unmounts_count,
                    plan.actions.len()
                );
                for act in &plan.actions {
                    match act {
                        PlanAction::MountJunction {
                            rel_path,
                            src_dir,
                            owner,
                        } => println!("  [junction] {rel_path} <- {} ({owner})", src_dir.display()),
                        PlanAction::MountFile {
                            rel_path,
                            owner,
                            force_copy,
                            ..
                        } => {
                            let tag = if *force_copy { "copy" } else { "link" };
                            println!("  [{tag:8}] {rel_path} ({owner})");
                        }
                    }
                }
                return Ok(());
            }
            let summary = apply_sync(&ws, &cfg, &profile)?;
            println!(
                "Synced profile '{}': unmounted {}, mounted {} files + {} junctions.",
                summary.profile,
                summary.unmounted,
                summary.mounted_files,
                summary.mounted_junctions
            );
            if summary.patched_shvdn_ini {
                println!(
                    "Updated ScriptHookVDotNet.ini ReloadKeyBinding={}",
                    cfg.game.reload_key.as_deref().unwrap_or("Insert")
                );
            }
            Ok(())
        }
        Commands::Launch {
            profile,
            offline,
            allow_drift,
            direct,
            dry_run,
        } => {
            let ws = find_workspace_root(cli.workspace.as_deref())?;
            let cfg = Config::load(&ws)?;
            cmd_launch(&ws, &cfg, profile, offline, allow_drift, direct, dry_run)
        }
        Commands::NewMod { name, lemonui } => {
            let ws = find_workspace_root(cli.workspace.as_deref())?;
            let mut cfg = Config::load(&ws)?;
            let rep = scaffold_mod(&ws, &mut cfg, &name, lemonui)?;
            println!(
                "Scaffolded C# mod '{}' (class {}Script) at {}",
                rep.mod_name,
                rep.class_name,
                rep.project_dir.display()
            );
            println!("  Project: {}", rep.csproj_path.display());
            println!(
                "  Next   : Add \"{}\" to a profile, run `gtamod dev {}`",
                rep.mod_name, rep.mod_name
            );
            Ok(())
        }
        Commands::Dev { name } => {
            let ws = find_workspace_root(cli.workspace.as_deref())?;
            let cfg = Config::load(&ws)?;
            run_dev_loop(&ws, &cfg, &name)
        }
    }
}

fn cmd_init(
    workspace_opt: Option<&Path>,
    game_dir_opt: Option<PathBuf>,
    steam_dir_opt: Option<PathBuf>,
) -> Result<()> {
    let ws = match workspace_opt {
        Some(p) => p.to_path_buf(),
        None => std::env::current_dir()?,
    };
    fs::create_dir_all(ws.join("mods"))?;
    fs::create_dir_all(ws.join(".gtamod"))?;

    let config_path = ws.join("gtamod.toml");
    if config_path.exists() {
        bail!("{} already exists", config_path.display());
    }

    let (steam_dir, game_dir) = match game_dir_opt {
        Some(dir) => (steam_dir_opt.or_else(gtamod::platform::find_steam_dir), dir),
        None => {
            let disc = discover_gtav_legacy(steam_dir_opt.as_deref())?;
            (disc.steam_dir, disc.game_dir)
        }
    };

    let mut profiles = BTreeMap::new();
    profiles.insert("default".to_string(), ProfileSpec { enable: Vec::new() });

    let cfg = Config {
        game: GameConfig {
            dir: game_dir.clone(),
            steam_dir,
            app_id: GTAV_LEGACY_APP_ID,
            pinned_version: None,
            default_profile: Some("default".to_string()),
            offline: false,
            reload_key: Some("Insert".to_string()),
            extra_args: Vec::new(),
        },
        mods: BTreeMap::new(),
        profiles,
    };
    cfg.save(&ws)?;

    println!("Initialized gtamod workspace at {}", ws.display());
    println!("  Game dir: {}", game_dir.display());
    println!("Next steps:");
    println!("  1. `gtamod pin save --lock`  (snapshot current working GTA5.exe + update*.rpf)");
    println!("  2. `gtamod add scripthookv <ScriptHookV.zip>`");
    println!("  3. `gtamod doctor`");
    Ok(())
}

fn cmd_doctor(workspace: &Path, cfg: &Config) -> Result<()> {
    println!("Workspace : {}", workspace.display());
    println!("Game dir  : {}", cfg.game.dir.display());

    match check_version_drift(cfg)? {
        VersionStatus::Matches { version } => {
            println!("Version   : OK ({version}, matches pinned_version)");
        }
        VersionStatus::Drifted { pinned, current } => {
            println!("Version   : DRIFT! current={current}, pinned={pinned}");
            println!("            Run `gtamod pin restore` to revert, or `gtamod pin save` to adopt {current}.");
        }
        VersionStatus::Unpinned { current } => {
            println!("Version   : {current} (not pinned yet — run `gtamod pin save --lock`)");
        }
        VersionStatus::MissingExe => {
            println!("Version   : MISSING (GTA5.exe not found in game dir)");
        }
    }

    if let Some(mp) = manifest_path_for_game(&cfg.game.dir, cfg.game.app_id) {
        match parse_app_manifest(&mp) {
            Ok(info) => {
                let lock = if info.read_only {
                    "LOCKED (read-only)"
                } else {
                    "unlocked"
                };
                println!(
                    "Steam ACF : {} (buildid={}, StateFlags={:?}, {})",
                    mp.display(),
                    info.buildid.as_deref().unwrap_or("?"),
                    info.state_flags,
                    lock
                );
            }
            Err(e) => println!("Steam ACF : {} (parse warning: {e})", mp.display()),
        }
    } else {
        println!("Steam ACF : not found next to game dir");
    }

    // Core frameworks check
    for (label, file) in [
        ("ASI Loader", "dinput8.dll"),
        ("ScriptHookV", "ScriptHookV.dll"),
        ("SHVDN", "ScriptHookVDotNet.asi"),
        ("OpenIV.asi", "OpenIV.asi"),
    ] {
        match find_file_ci(&cfg.game.dir, file) {
            Some(p) => {
                let ver = read_pe_version(&p)
                    .map(|v| format!(" (v{v})"))
                    .unwrap_or_default();
                println!("Framework : {label:<12} present{ver}");
            }
            None => println!("Framework : {label:<12} missing"),
        }
    }

    // SHVDN reload key check
    if let Some(ini) = find_file_ci(&cfg.game.dir, "ScriptHookVDotNet.ini") {
        let raw = fs::read_to_string(&ini).unwrap_or_default();
        let binding = raw
            .lines()
            .find_map(|l| {
                let (k, v) = l.trim().split_once('=')?;
                k.trim()
                    .eq_ignore_ascii_case("ReloadKeyBinding")
                    .then(|| v.trim().to_string())
            })
            .unwrap_or_else(|| "missing".to_string());
        println!("SHVDN INI : ReloadKeyBinding={binding}");
    }

    // OpenIV mods/ check
    let mods_dir = cfg.game.dir.join("mods");
    let state = MountState::load(workspace)?;
    let mods_managed = state
        .mounted
        .iter()
        .any(|m| m.rel_path.eq_ignore_ascii_case("mods"));
    if mods_dir.symlink_metadata().is_ok() {
        let tag = if mods_managed {
            "managed by gtamod"
        } else {
            "UNMANAGED (run `gtamod capture-mods <name>` to manage via profiles)"
        };
        println!("mods/ dir : present ({tag})");
    } else {
        println!("mods/ dir : absent");
    }

    println!(
        "Profile   : {} ({} tracked entries)",
        state.active_profile.as_deref().unwrap_or("vanilla/none"),
        state.mounted.len()
    );

    if let Some(fw) = query_offline_firewall_active() {
        println!(
            "Firewall  : {}",
            if fw {
                "offline block ACTIVE"
            } else {
                "normal (no gtamod block)"
            }
        );
    }

    Ok(())
}

fn cmd_pin(workspace: &Path, cfg: &mut Config, action: PinAction) -> Result<()> {
    match action {
        PinAction::Save { lock } => {
            let pin = save_pin(workspace, cfg, lock)?;
            let total_mb: f64 =
                pin.files.iter().map(|f| f.size as f64).sum::<f64>() / (1024.0 * 1024.0);
            println!(
                "Pinned GTA V Legacy v{} ({} files, {:.1} MiB, Steam buildid={})",
                pin.version,
                pin.files.len(),
                total_mb,
                pin.steam_buildid.as_deref().unwrap_or("unknown")
            );
            if lock {
                println!(
                    "Locked Steam appmanifest_{}.acf read-only.",
                    cfg.game.app_id
                );
            }
            Ok(())
        }
        PinAction::List => {
            let pins = list_pins(workspace)?;
            if pins.is_empty() {
                println!("No pins saved yet. Run `gtamod pin save --lock`.");
                return Ok(());
            }
            for p in pins {
                let active = cfg.game.pinned_version.as_deref() == Some(p.version.as_str());
                let mark = if active { "*" } else { " " };
                let mb: f64 =
                    p.files.iter().map(|f| f.size as f64).sum::<f64>() / (1024.0 * 1024.0);
                println!(
                    "{mark} v{}  ({} files, {:.1} MiB, buildid={}, saved {})",
                    p.version,
                    p.files.len(),
                    mb,
                    p.steam_buildid.as_deref().unwrap_or("?"),
                    p.created_utc
                );
            }
            Ok(())
        }
        PinAction::Restore { version } => {
            let pin = restore_pin(workspace, cfg, version.as_deref())?;
            println!(
                "Verified checksums and restored GTA V Legacy v{} ({} files).",
                pin.version,
                pin.files.len()
            );
            Ok(())
        }
        PinAction::Lock => {
            let mp = manifest_path_for_game(&cfg.game.dir, cfg.game.app_id).ok_or_else(|| {
                anyhow::anyhow!(
                    "appmanifest_{}.acf not found next to {}",
                    cfg.game.app_id,
                    cfg.game.dir.display()
                )
            })?;
            set_manifest_locked(&mp, true)?;
            println!("Locked {} (read-only).", mp.display());
            Ok(())
        }
        PinAction::Unlock => {
            let mp = manifest_path_for_game(&cfg.game.dir, cfg.game.app_id).ok_or_else(|| {
                anyhow::anyhow!(
                    "appmanifest_{}.acf not found next to {}",
                    cfg.game.app_id,
                    cfg.game.dir.display()
                )
            })?;
            set_manifest_locked(&mp, false)?;
            println!("Unlocked {} (writable).", mp.display());
            Ok(())
        }
    }
}

fn cmd_offline(cfg: &Config, action: OfflineAction) -> Result<()> {
    match action {
        OfflineAction::On { dry_run } => {
            let cmds = set_offline_firewall(true, &cfg.game.dir, dry_run)?;
            for c in &cmds {
                println!("  {c}");
            }
            if dry_run {
                println!("(dry-run: no firewall rules modified)");
            } else {
                println!("Offline firewall block enabled for GTA5 + Rockstar Games Launcher.");
            }
            Ok(())
        }
        OfflineAction::Off { dry_run } => {
            let cmds = set_offline_firewall(false, &cfg.game.dir, dry_run)?;
            for c in &cmds {
                println!("  {c}");
            }
            if dry_run {
                println!("(dry-run: no firewall rules modified)");
            } else {
                println!("Offline firewall block removed.");
            }
            Ok(())
        }
        OfflineAction::Status => {
            match query_offline_firewall_active() {
                Some(true) => println!("Offline firewall block: ACTIVE"),
                Some(false) => println!("Offline firewall block: inactive"),
                None => println!("Offline firewall status is only supported on Windows."),
            }
            Ok(())
        }
    }
}

fn cmd_launch(
    workspace: &Path,
    cfg: &Config,
    profile_opt: Option<String>,
    offline_flag: bool,
    allow_drift: bool,
    direct: bool,
    dry_run: bool,
) -> Result<()> {
    match check_version_drift(cfg)? {
        VersionStatus::Matches { version } => {
            println!("Preflight OK: GTA5.exe v{version} matches pinned version.");
        }
        VersionStatus::Drifted { pinned, current } => {
            if !allow_drift {
                bail!(
                    "version drift detected: GTA5.exe is v{current}, but pinned_version is v{pinned}.\n\
                     Run `gtamod pin restore` to revert, `gtamod pin save` to adopt v{current}, or pass `--allow-drift`."
                );
            }
            eprintln!(
                "Warning: launching despite version drift (current={current}, pinned={pinned})."
            );
        }
        VersionStatus::Unpinned { current } => {
            println!("Note: GTA5.exe v{current} is not pinned yet (`gtamod pin save --lock`).");
        }
        VersionStatus::MissingExe => {
            bail!("GTA5.exe not found in {}", cfg.game.dir.display());
        }
    }

    if let Some(profile) = profile_opt.or_else(|| cfg.game.default_profile.clone()) {
        if dry_run {
            let plan = plan_sync(workspace, cfg, &profile)?;
            println!(
                "Dry-run sync '{}': {} actions (unmount {})",
                plan.profile,
                plan.actions.len(),
                plan.unmounts_count
            );
        } else {
            let summary = apply_sync(workspace, cfg, &profile)?;
            println!(
                "Synced '{}': {} files + {} junctions.",
                summary.profile, summary.mounted_files, summary.mounted_junctions
            );
        }
    }

    let mut args = vec!["-nobattleye".to_string()];
    if offline_flag || cfg.game.offline {
        args.push("-scOfflineOnly".to_string());
    }
    for extra in &cfg.game.extra_args {
        if !args.iter().any(|a| a.eq_ignore_ascii_case(extra)) {
            args.push(extra.clone());
        }
    }

    let (exe, argv) = spawn_game(
        cfg.game.steam_dir.as_deref(),
        &cfg.game.dir,
        cfg.game.app_id,
        &args,
        direct,
        dry_run,
    )?;
    if dry_run {
        println!("Dry-run launch: {} {}", exe.display(), argv.join(" "));
    } else {
        println!("Launched: {} {}", exe.display(), argv.join(" "));
    }
    Ok(())
}
