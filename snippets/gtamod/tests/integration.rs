use gtamod::config::{Config, GameConfig, ModKind, ProfileSpec};
use gtamod::dev::scaffold_mod;
use gtamod::ingest::{ingest_mod, LayoutMode};
use gtamod::pe::build_synthetic_pe;
use gtamod::pin::{check_version_drift, list_pins, restore_pin, save_pin, VersionStatus};
use gtamod::platform;
use gtamod::steam::{
    discover_gtav_legacy, parse_app_manifest, set_manifest_locked, GTAV_LEGACY_APP_ID,
};
use gtamod::sync::{apply_sync, capture_mods_dir, plan_sync};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use tempfile::TempDir;
use zip::write::SimpleFileOptions;
use zip::ZipWriter;

struct FakeEnv {
    _root: TempDir,
    steam_dir: PathBuf,
    game_dir: PathBuf,
    manifest_path: PathBuf,
    workspace: PathBuf,
}

impl FakeEnv {
    fn new(version: (u16, u16, u16, u16)) -> Self {
        let root = TempDir::new().unwrap();
        let steam_dir = root.path().join("Steam");
        let lib2 = root.path().join("SteamLibrary2");
        let steamapps2 = lib2.join("steamapps");
        let game_dir = steamapps2.join("common").join("Grand Theft Auto V");
        let workspace = root.path().join("workspace");

        fs::create_dir_all(steam_dir.join("steamapps")).unwrap();
        fs::create_dir_all(game_dir.join("update")).unwrap();
        fs::create_dir_all(workspace.join("mods")).unwrap();
        fs::create_dir_all(workspace.join(".gtamod")).unwrap();

        // Write libraryfolders.vdf pointing to SteamLibrary2.
        let lib2_escaped = lib2.to_string_lossy().replace('\\', "\\\\");
        fs::write(
            steam_dir.join("steamapps").join("libraryfolders.vdf"),
            format!("\"libraryfolders\"\n{{\n  \"0\" {{ \"path\" \"{lib2_escaped}\" }}\n}}\n"),
        )
        .unwrap();

        // Write appmanifest_271590.acf.
        let manifest_path = steamapps2.join("appmanifest_271590.acf");
        fs::write(
            &manifest_path,
            r#"
"AppState"
{
    "appid" "271590"
    "installdir" "Grand Theft Auto V"
    "StateFlags" "4"
    "buildid" "16700001"
}
"#,
        )
        .unwrap();

        // Write core GTA V Legacy binaries & update RPFs.
        let pe = build_synthetic_pe(version.0, version.1, version.2, version.3);
        fs::write(game_dir.join("GTA5.exe"), &pe).unwrap();
        fs::write(game_dir.join("PlayGTAV.exe"), b"play-gtav-v1").unwrap();
        fs::write(game_dir.join("update").join("update.rpf"), b"rpf-v1").unwrap();
        fs::write(game_dir.join("update").join("update2.rpf"), b"rpf2-v1").unwrap();

        Self {
            _root: root,
            steam_dir,
            game_dir,
            manifest_path,
            workspace,
        }
    }

    fn base_config(&self) -> Config {
        let mut profiles = BTreeMap::new();
        profiles.insert("default".to_string(), ProfileSpec { enable: Vec::new() });
        let cfg = Config {
            game: GameConfig {
                dir: self.game_dir.clone(),
                steam_dir: Some(self.steam_dir.clone()),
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
        cfg.save(&self.workspace).unwrap();
        cfg
    }
}

fn make_zip(path: &Path, entries: &[(&str, &[u8])]) {
    let file = File::create(path).unwrap();
    let mut zip = ZipWriter::new(file);
    let opts = SimpleFileOptions::default();
    for (name, data) in entries {
        zip.start_file(*name, opts).unwrap();
        zip.write_all(data).unwrap();
    }
    zip.finish().unwrap();
}

#[test]
fn steam_discovery_finds_gtav_in_secondary_library() {
    let env = FakeEnv::new((1, 0, 3411, 0));
    let disc = discover_gtav_legacy(Some(&env.steam_dir)).expect("should discover GTA V");
    assert_eq!(disc.game_dir, env.game_dir);
    assert_eq!(
        disc.manifest_path.as_deref(),
        Some(env.manifest_path.as_path())
    );
}

#[test]
fn pin_save_detects_drift_verifies_checksum_and_restores() {
    let env = FakeEnv::new((1, 0, 3411, 0));
    let mut cfg = env.base_config();

    let pin = save_pin(&env.workspace, &mut cfg, true).expect("pin save should succeed");
    assert_eq!(pin.version, "1.0.3411.0");
    assert_eq!(pin.steam_buildid.as_deref(), Some("16700001"));
    assert_eq!(pin.files.len(), 4);
    assert!(parse_app_manifest(&env.manifest_path).unwrap().read_only);
    assert_eq!(list_pins(&env.workspace).unwrap().len(), 1);
    assert_eq!(
        check_version_drift(&cfg).unwrap(),
        VersionStatus::Matches {
            version: "1.0.3411.0".into()
        }
    );

    // Simulate Steam pushing a patch that breaks ScriptHookV.
    let patched_pe = build_synthetic_pe(1, 0, 3442, 0);
    fs::write(env.game_dir.join("GTA5.exe"), &patched_pe).unwrap();
    fs::write(env.game_dir.join("update").join("update.rpf"), b"rpf-v2").unwrap();

    assert_eq!(
        check_version_drift(&cfg).unwrap(),
        VersionStatus::Drifted {
            pinned: "1.0.3411.0".into(),
            current: "1.0.3442.0".into()
        }
    );

    // Corrupting the snapshot must abort restore BEFORE touching GTA5.exe.
    let snap_rpf = env
        .workspace
        .join(".gtamod/pins/1.0.3411.0/update/update.rpf");
    let orig_snap = fs::read(&snap_rpf).unwrap();
    fs::write(&snap_rpf, b"corrupted").unwrap();
    assert!(restore_pin(&env.workspace, &mut cfg, None).is_err());
    assert_eq!(
        check_version_drift(&cfg).unwrap(),
        VersionStatus::Drifted {
            pinned: "1.0.3411.0".into(),
            current: "1.0.3442.0".into()
        }
    );

    // Fix snapshot and restore cleanly.
    fs::write(&snap_rpf, &orig_snap).unwrap();
    restore_pin(&env.workspace, &mut cfg, None).expect("restore should succeed");
    assert_eq!(
        check_version_drift(&cfg).unwrap(),
        VersionStatus::Matches {
            version: "1.0.3411.0".into()
        }
    );
    assert_eq!(
        fs::read(env.game_dir.join("update").join("update.rpf")).unwrap(),
        b"rpf-v1"
    );

    // Clean up read-only flag so TempDir cleanup always succeeds on Windows too.
    set_manifest_locked(&env.manifest_path, false).unwrap();
}

#[test]
fn ingest_unwraps_scripthookv_chaos_scripts_and_blocks_zip_slip() {
    let env = FakeEnv::new((1, 0, 3411, 0));
    let mut cfg = env.base_config();
    let dl = env._root.path().join("downloads");
    fs::create_dir_all(&dl).unwrap();

    // 1. Official ScriptHookV layout: wrapper/bin/{dinput8.dll, ScriptHookV.dll} + wrapper/readme.txt
    let shv_zip = dl.join("ScriptHookV.zip");
    make_zip(
        &shv_zip,
        &[
            ("ScriptHookV_1.0.3411.0/readme.txt", b"readme"),
            ("ScriptHookV_1.0.3411.0/bin/dinput8.dll", b"dinput8"),
            (
                "ScriptHookV_1.0.3411.0/bin/ScriptHookV.dll",
                &build_synthetic_pe(1, 0, 3411, 0),
            ),
        ],
    );
    let rep = ingest_mod(
        &env.workspace,
        &mut cfg,
        "scripthookv",
        &shv_zip,
        LayoutMode::Auto,
        false,
    )
    .expect("scripthookv ingest");
    assert_eq!(rep.kind, ModKind::Framework);
    assert!(env.workspace.join("mods/scripthookv/dinput8.dll").is_file());
    assert!(env
        .workspace
        .join("mods/scripthookv/ScriptHookV.dll")
        .is_file());

    // 2. Chaos Mod layout: wrapper/{ChaosMod.asi, chaosmod/effects.ini}
    let chaos_zip = dl.join("ChaosMod.zip");
    make_zip(
        &chaos_zip,
        &[
            ("ChaosModV_2.1/ChaosMod.asi", b"chaos-asi"),
            ("ChaosModV_2.1/chaosmod/effects.ini", b"[effects]\n"),
        ],
    );
    ingest_mod(
        &env.workspace,
        &mut cfg,
        "chaos-mod",
        &chaos_zip,
        LayoutMode::Auto,
        false,
    )
    .expect("chaos ingest");
    assert!(env.workspace.join("mods/chaos-mod/ChaosMod.asi").is_file());
    assert!(env
        .workspace
        .join("mods/chaos-mod/chaosmod/effects.ini")
        .is_file());

    // 3. Raw C# script archive -> auto-placed under scripts/
    let script_zip = dl.join("CoolScript.zip");
    make_zip(&script_zip, &[("CoolScript.cs", b"public class Cool {}")]);
    let rep = ingest_mod(
        &env.workspace,
        &mut cfg,
        "cool-script",
        &script_zip,
        LayoutMode::Auto,
        false,
    )
    .expect("script ingest");
    assert_eq!(rep.layout_used, LayoutMode::Scripts);
    assert!(env
        .workspace
        .join("mods/cool-script/scripts/CoolScript.cs")
        .is_file());

    // 4. Zip-slip attack archive must be rejected!
    let evil_zip = dl.join("evil.zip");
    make_zip(&evil_zip, &[("../../escaped.dll", b"pwned")]);
    assert!(ingest_mod(
        &env.workspace,
        &mut cfg,
        "evil",
        &evil_zip,
        LayoutMode::Auto,
        false
    )
    .is_err());
    assert!(!env.workspace.join("escaped.dll").exists());
}

#[test]
fn openiv_mods_capture_junction_mount_and_safe_vanilla_unmount() {
    let env = FakeEnv::new((1, 0, 3411, 0));
    let mut cfg = env.base_config();

    // Simulate user running OpenIV once to install JulioNIB's Superman .oiv into <game_dir>/mods/
    let openiv_rpf = env
        .game_dir
        .join("mods/update/x64/dlcpacks/superman/dlc.rpf");
    fs::create_dir_all(openiv_rpf.parent().unwrap()).unwrap();
    fs::write(&openiv_rpf, b"superman-oiv-data").unwrap();

    // A profile trying to mount a different `mods/` must refuse to clobber unmanaged `mods/`.
    let other_mods = env.workspace.join("mods/other-rpf/mods/update/update.rpf");
    fs::create_dir_all(other_mods.parent().unwrap()).unwrap();
    fs::write(&other_mods, b"other").unwrap();
    cfg.mods.insert(
        "other-rpf".into(),
        gtamod::config::ModSpec {
            path: PathBuf::from("mods/other-rpf"),
            stage: None,
            kind: ModKind::Mod,
        },
    );
    cfg.profiles.insert(
        "other".into(),
        ProfileSpec {
            enable: vec!["other-rpf".into()],
        },
    );
    let err = plan_sync(&env.workspace, &cfg, "other").unwrap_err();
    assert!(
        err.to_string().contains("capture-mods"),
        "expected capture-mods hint, got: {err}"
    );

    // Capture the OpenIV mods/ folder into workspace cleanly.
    let cap = capture_mods_dir(&env.workspace, &mut cfg, "superman-rpf").unwrap();
    assert_eq!(cap.file_count, 1);
    assert!(!env.game_dir.join("mods").exists());
    assert!(env
        .workspace
        .join("mods/superman-rpf/mods/update/x64/dlcpacks/superman/dlc.rpf")
        .is_file());

    // Also add SHVDN with ReloadKeyBinding=None to verify copy-before-patch protects workspace file.
    let shvdn_dir = env.workspace.join("mods/shvdn");
    fs::create_dir_all(&shvdn_dir).unwrap();
    fs::write(shvdn_dir.join("ScriptHookVDotNet.asi"), b"shvdn").unwrap();
    fs::write(
        shvdn_dir.join("ScriptHookVDotNet.ini"),
        "ConsoleKey=F4\nReloadKeyBinding=None\n",
    )
    .unwrap();
    cfg.mods.insert(
        "shvdn".into(),
        gtamod::config::ModSpec {
            path: PathBuf::from("mods/shvdn"),
            stage: None,
            kind: ModKind::Framework,
        },
    );

    // Also add a script mod to verify `scripts/` is a real dir (never a junction!).
    let sm_dir = env.workspace.join("mods/trainer/scripts");
    fs::create_dir_all(&sm_dir).unwrap();
    fs::write(sm_dir.join("Trainer.dll"), b"trainer").unwrap();
    cfg.mods.insert(
        "trainer".into(),
        gtamod::config::ModSpec {
            path: PathBuf::from("mods/trainer"),
            stage: None,
            kind: ModKind::Mod,
        },
    );

    cfg.profiles.insert(
        "superman".into(),
        ProfileSpec {
            enable: vec!["shvdn".into(), "superman-rpf".into(), "trainer".into()],
        },
    );
    cfg.save(&env.workspace).unwrap();

    // Sync `superman` profile!
    let sum = apply_sync(&env.workspace, &cfg, "superman").unwrap();
    assert_eq!(sum.mounted_junctions, 1); // `mods`
    assert!(sum.patched_shvdn_ini);
    assert!(platform::is_dir_link(&env.game_dir.join("mods")));
    assert!(!platform::is_dir_link(&env.game_dir.join("scripts"))); // NEVER junction scripts/!
    assert_eq!(
        fs::read(
            env.game_dir
                .join("mods/update/x64/dlcpacks/superman/dlc.rpf")
        )
        .unwrap(),
        b"superman-oiv-data"
    );
    // Game dir INI is patched, workspace source INI is untouched!
    assert!(
        fs::read_to_string(env.game_dir.join("ScriptHookVDotNet.ini"))
            .unwrap()
            .contains("ReloadKeyBinding=Insert")
    );
    assert!(fs::read_to_string(shvdn_dir.join("ScriptHookVDotNet.ini"))
        .unwrap()
        .contains("ReloadKeyBinding=None"));

    // Sync `vanilla`: removes ONLY the junction/links and preserves workspace data 100%!
    let van = apply_sync(&env.workspace, &cfg, "vanilla").unwrap();
    assert!(van.unmounted >= 3);
    assert!(!env.game_dir.join("mods").exists());
    assert!(!env.game_dir.join("ScriptHookVDotNet.asi").exists());
    assert!(env
        .workspace
        .join("mods/superman-rpf/mods/update/x64/dlcpacks/superman/dlc.rpf")
        .is_file());
    // Vanilla core files untouched!
    assert!(env.game_dir.join("GTA5.exe").is_file());
}

#[test]
fn detects_case_insensitive_mod_conflict_without_modifying_game_dir() {
    let env = FakeEnv::new((1, 0, 3411, 0));
    let mut cfg = env.base_config();

    fs::create_dir_all(env.workspace.join("mods/mod-a/Scripts")).unwrap();
    fs::write(env.workspace.join("mods/mod-a/Scripts/NativeUI.dll"), b"a").unwrap();
    fs::create_dir_all(env.workspace.join("mods/mod-b/scripts")).unwrap();
    fs::write(env.workspace.join("mods/mod-b/scripts/nativeui.dll"), b"b").unwrap();

    for name in ["mod-a", "mod-b"] {
        cfg.mods.insert(
            name.into(),
            gtamod::config::ModSpec {
                path: PathBuf::from(format!("mods/{name}")),
                stage: None,
                kind: ModKind::Mod,
            },
        );
    }
    cfg.profiles.insert(
        "conflict".into(),
        ProfileSpec {
            enable: vec!["mod-a".into(), "mod-b".into()],
        },
    );

    let err = apply_sync(&env.workspace, &cfg, "conflict").unwrap_err();
    assert!(err.to_string().contains("mod conflict"), "got: {err}");
    assert!(!env.game_dir.join("scripts").exists());
    assert!(!env.game_dir.join("Scripts").exists());
}

#[test]
fn new_mod_scaffolds_shvdn3_project_and_cli_e2e_dry_run_works() {
    let env = FakeEnv::new((1, 0, 3411, 0));
    let mut cfg = env.base_config();

    let rep = scaffold_mod(&env.workspace, &mut cfg, "super-jump", true).unwrap();
    assert_eq!(rep.class_name, "SuperJump");
    let csproj = fs::read_to_string(&rep.csproj_path).unwrap();
    assert!(csproj.contains("ScriptHookVDotNet3"));
    assert!(csproj.contains("LemonUI.SHVDN3"));
    assert!(csproj.contains("GtaScriptsDir"));

    let cs = fs::read_to_string(rep.project_dir.join("src/SuperJump.cs")).unwrap();
    assert!(cs.contains("Notification.Show"));
    assert!(!cs.contains("UI.Notify"));
    assert!(rep.project_dir.join("AGENTS.md").is_file());
    assert_eq!(cfg.mods["super-jump"].stage.as_deref(), Some("dist"));

    // Run actual compiled `gtamod` binary end-to-end!
    let bin = env!("CARGO_BIN_EXE_gtamod");
    let out = Command::new(bin)
        .args([
            "--workspace",
            env.workspace.to_str().unwrap(),
            "pin",
            "save",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "pin save stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );

    let out = Command::new(bin)
        .args(["--workspace", env.workspace.to_str().unwrap(), "doctor"])
        .output()
        .unwrap();
    assert!(out.status.success());
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(stdout.contains("1.0.3411.0"), "doctor output:\n{stdout}");

    let out = Command::new(bin)
        .args([
            "--workspace",
            env.workspace.to_str().unwrap(),
            "launch",
            "default",
            "--offline",
            "--dry-run",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "launch stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(stdout.contains("-nobattleye"), "launch output:\n{stdout}");
    assert!(
        stdout.contains("-scOfflineOnly"),
        "launch output:\n{stdout}"
    );
    assert!(
        stdout.contains("-applaunch 271590"),
        "launch output:\n{stdout}"
    );

    // Simulate patch drift -> launch must refuse without --allow-drift, succeed with --allow-drift.
    let patched = build_synthetic_pe(1, 0, 3500, 0);
    fs::write(env.game_dir.join("GTA5.exe"), &patched).unwrap();

    let blocked = Command::new(bin)
        .args([
            "--workspace",
            env.workspace.to_str().unwrap(),
            "launch",
            "default",
            "--dry-run",
        ])
        .output()
        .unwrap();
    assert!(
        !blocked.status.success(),
        "expected launch to block on drift"
    );
    assert!(
        String::from_utf8_lossy(&blocked.stderr).contains("version drift"),
        "stderr: {}",
        String::from_utf8_lossy(&blocked.stderr)
    );

    let allowed = Command::new(bin)
        .args([
            "--workspace",
            env.workspace.to_str().unwrap(),
            "launch",
            "default",
            "--allow-drift",
            "--dry-run",
        ])
        .output()
        .unwrap();
    assert!(
        allowed.status.success(),
        "expected --allow-drift to succeed"
    );
}

#[test]
fn switching_between_single_owner_mods_junction_and_multi_mod_mods_dir() {
    let env = FakeEnv::new((1, 0, 3411, 0));
    let mut cfg = env.base_config();

    fs::create_dir_all(env.workspace.join("mods/rpf-a/mods/update/x64/dlcpacks/a")).unwrap();
    fs::write(
        env.workspace
            .join("mods/rpf-a/mods/update/x64/dlcpacks/a/dlc.rpf"),
        b"dlc-a",
    )
    .unwrap();
    fs::create_dir_all(env.workspace.join("mods/rpf-b/mods/update/x64/dlcpacks/b")).unwrap();
    fs::write(
        env.workspace
            .join("mods/rpf-b/mods/update/x64/dlcpacks/b/dlc.rpf"),
        b"dlc-b",
    )
    .unwrap();

    for name in ["rpf-a", "rpf-b"] {
        cfg.mods.insert(
            name.into(),
            gtamod::config::ModSpec {
                path: PathBuf::from(format!("mods/{name}")),
                stage: None,
                kind: ModKind::Mod,
            },
        );
    }
    cfg.profiles.insert(
        "single".into(),
        ProfileSpec {
            enable: vec!["rpf-a".into()],
        },
    );
    cfg.profiles.insert(
        "both".into(),
        ProfileSpec {
            enable: vec!["rpf-a".into(), "rpf-b".into()],
        },
    );
    cfg.save(&env.workspace).unwrap();

    // 1. Mount single-owner profile -> `mods` is a junction.
    let s1 = apply_sync(&env.workspace, &cfg, "single").unwrap();
    assert_eq!(s1.mounted_junctions, 1);
    assert!(platform::is_dir_link(&env.game_dir.join("mods")));

    // 2. Switch directly to multi-mod profile sharing `mods/` -> unmounts junction, mounts real dir + both files.
    let s2 = apply_sync(&env.workspace, &cfg, "both").unwrap();
    assert_eq!(s2.mounted_junctions, 0);
    assert_eq!(s2.mounted_files, 2);
    assert!(!platform::is_dir_link(&env.game_dir.join("mods")));
    assert_eq!(
        fs::read(env.game_dir.join("mods/update/x64/dlcpacks/a/dlc.rpf")).unwrap(),
        b"dlc-a"
    );
    assert_eq!(
        fs::read(env.game_dir.join("mods/update/x64/dlcpacks/b/dlc.rpf")).unwrap(),
        b"dlc-b"
    );

    // 3. Switch back to single-owner profile -> unmounts files + empty dirs, mounts junction again!
    let s3 = apply_sync(&env.workspace, &cfg, "single").unwrap();
    assert_eq!(s3.mounted_junctions, 1);
    assert!(platform::is_dir_link(&env.game_dir.join("mods")));
    assert!(!env
        .game_dir
        .join("mods/update/x64/dlcpacks/b/dlc.rpf")
        .exists());
    // Workspace files remain intact!
    assert!(env
        .workspace
        .join("mods/rpf-b/mods/update/x64/dlcpacks/b/dlc.rpf")
        .is_file());
}
