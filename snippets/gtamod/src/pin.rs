use crate::config::{pins_root, utc_now_iso8601, Config, PinManifest, PinnedFile};
use crate::pe::read_pe_version;
use crate::steam::{manifest_path_for_game, parse_app_manifest, set_manifest_locked};
use anyhow::{bail, Context, Result};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};

/// Core files that change across GTA V Legacy patches and break ScriptHookV / RAGE hooks.
/// Required files must exist; optional files are snapshotted when present.
pub const REQUIRED_PIN_FILES: &[&str] = &["GTA5.exe", "update/update.rpf"];
pub const OPTIONAL_PIN_FILES: &[&str] = &[
    "PlayGTAV.exe",
    "GTAVLanguageSelect.exe",
    "update/update2.rpf",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VersionStatus {
    Matches { version: String },
    Drifted { pinned: String, current: String },
    Unpinned { current: String },
    MissingExe,
}

pub fn sha256_file(path: &Path) -> Result<(String, u64)> {
    let mut file =
        File::open(path).with_context(|| format!("failed to open {}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let n = file
            .read(&mut buf)
            .with_context(|| format!("failed to read {}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total += n as u64;
    }
    Ok((hex::encode(hasher.finalize()), total))
}

pub fn check_version_drift(cfg: &Config) -> Result<VersionStatus> {
    let exe = cfg.game.dir.join("GTA5.exe");
    if !exe.is_file() {
        return Ok(VersionStatus::MissingExe);
    }
    let current = read_pe_version(&exe)?.to_string();
    Ok(match &cfg.game.pinned_version {
        Some(pinned) if pinned == &current => VersionStatus::Matches { version: current },
        Some(pinned) => VersionStatus::Drifted {
            pinned: pinned.clone(),
            current,
        },
        None => VersionStatus::Unpinned { current },
    })
}

pub fn save_pin(workspace: &Path, cfg: &mut Config, lock_manifest: bool) -> Result<PinManifest> {
    let exe = cfg.game.dir.join("GTA5.exe");
    if !exe.is_file() {
        bail!("GTA5.exe not found in {}", cfg.game.dir.display());
    }
    let version = read_pe_version(&exe)
        .context("could not read PE file version from GTA5.exe")?
        .to_string();

    let mut rel_files: Vec<&str> = Vec::new();
    for &req in REQUIRED_PIN_FILES {
        let src = rel_to_path(&cfg.game.dir, req);
        if !src.is_file() {
            bail!(
                "required game file missing for pin snapshot: {}",
                src.display()
            );
        }
        rel_files.push(req);
    }
    for &opt in OPTIONAL_PIN_FILES {
        if rel_to_path(&cfg.game.dir, opt).is_file() {
            rel_files.push(opt);
        }
    }

    let pin_dir = pins_root(workspace).join(&version);
    fs::create_dir_all(&pin_dir)
        .with_context(|| format!("failed to create {}", pin_dir.display()))?;

    let mut pinned_files = Vec::with_capacity(rel_files.len());
    for rel in rel_files {
        let src = rel_to_path(&cfg.game.dir, rel);
        let dst = rel_to_path(&pin_dir, rel);
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::copy(&src, &dst).with_context(|| {
            format!("failed to snapshot {} -> {}", src.display(), dst.display())
        })?;
        let (sha256, size) = sha256_file(&dst)?;
        pinned_files.push(PinnedFile {
            rel_path: rel.to_string(),
            sha256,
            size,
        });
    }

    let manifest_path = manifest_path_for_game(&cfg.game.dir, cfg.game.app_id);
    let steam_buildid = manifest_path
        .as_deref()
        .and_then(|p| parse_app_manifest(p).ok())
        .and_then(|m| m.buildid);

    let pin = PinManifest {
        version: version.clone(),
        steam_buildid,
        created_utc: utc_now_iso8601(),
        files: pinned_files,
    };

    let pin_toml = pin_dir.join("pin.toml");
    fs::write(&pin_toml, toml::to_string_pretty(&pin)?)
        .with_context(|| format!("failed to write {}", pin_toml.display()))?;

    cfg.game.pinned_version = Some(version);
    cfg.save(workspace)?;

    if lock_manifest {
        if let Some(mp) = manifest_path {
            set_manifest_locked(&mp, true)?;
        }
    }

    Ok(pin)
}

pub fn load_pin(workspace: &Path, version: &str) -> Result<(PathBuf, PinManifest)> {
    let pin_dir = pins_root(workspace).join(version);
    let pin_toml = pin_dir.join("pin.toml");
    let raw = fs::read_to_string(&pin_toml)
        .with_context(|| format!("pin '{}' not found at {}", version, pin_toml.display()))?;
    let manifest: PinManifest =
        toml::from_str(&raw).with_context(|| format!("failed to parse {}", pin_toml.display()))?;
    Ok((pin_dir, manifest))
}

pub fn list_pins(workspace: &Path) -> Result<Vec<PinManifest>> {
    let root = pins_root(workspace);
    if !root.is_dir() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for entry in fs::read_dir(&root)? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            let pin_toml = entry.path().join("pin.toml");
            if pin_toml.is_file() {
                if let Ok(raw) = fs::read_to_string(&pin_toml) {
                    if let Ok(m) = toml::from_str::<PinManifest>(&raw) {
                        out.push(m);
                    }
                }
            }
        }
    }
    out.sort_by(|a, b| a.version.cmp(&b.version));
    Ok(out)
}

pub fn restore_pin(
    workspace: &Path,
    cfg: &mut Config,
    version: Option<&str>,
) -> Result<PinManifest> {
    let target_ver = match version {
        Some(v) => v.to_string(),
        None => cfg.game.pinned_version.clone().ok_or_else(|| {
            anyhow::anyhow!("no pinned_version set in gtamod.toml; pass an explicit version")
        })?,
    };

    let (pin_dir, manifest) = load_pin(workspace, &target_ver)?;

    // Verify all snapshot checksums BEFORE modifying anything in the game directory.
    for f in &manifest.files {
        let src = rel_to_path(&pin_dir, &f.rel_path);
        if !src.is_file() {
            bail!(
                "corrupt pin '{}': missing snapshot file {}",
                target_ver,
                src.display()
            );
        }
        let (actual_hash, actual_size) = sha256_file(&src)?;
        if actual_hash != f.sha256 || actual_size != f.size {
            bail!(
                "corrupt pin '{}': checksum mismatch on {} (expected {}, got {})",
                target_ver,
                f.rel_path,
                f.sha256,
                actual_hash
            );
        }
    }

    for f in &manifest.files {
        let src = rel_to_path(&pin_dir, &f.rel_path);
        let dst = rel_to_path(&cfg.game.dir, &f.rel_path);
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent)?;
        }
        if let Err(err) = fs::copy(&src, &dst) {
            if err.kind() == io::ErrorKind::PermissionDenied {
                bail!(
                    "permission denied writing {} (is GTA V or Rockstar Games Launcher still running?)",
                    dst.display()
                );
            }
            return Err(err).with_context(|| {
                format!("failed to restore {} -> {}", src.display(), dst.display())
            });
        }
    }

    cfg.game.pinned_version = Some(manifest.version.clone());
    cfg.save(workspace)?;
    Ok(manifest)
}

pub fn rel_to_path(base: &Path, rel: &str) -> PathBuf {
    let mut p = base.to_path_buf();
    for comp in rel.split('/') {
        if !comp.is_empty() {
            p.push(comp);
        }
    }
    p
}
