use crate::config::{
    validate_slug, Config, ModKind, ModSpec, MountState, MountedEntry, MountedKind,
};
use crate::ingest::copy_dir_recursive;
use crate::pin::rel_to_path;
use crate::platform;
use anyhow::{bail, Context, Result};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use walkdir::WalkDir;

#[derive(Debug, Clone)]
pub enum PlanAction {
    MountJunction {
        rel_path: String,
        src_dir: PathBuf,
        owner: String,
    },
    MountFile {
        rel_path: String,
        src_file: PathBuf,
        owner: String,
        /// Always copy (never hardlink) files we may patch in-place (e.g. ScriptHookVDotNet.ini).
        force_copy: bool,
    },
}

#[derive(Debug, Clone)]
pub struct SyncPlan {
    pub profile: String,
    pub actions: Vec<PlanAction>,
    pub unmounts_count: usize,
}

#[derive(Debug, Clone)]
pub struct SyncSummary {
    pub profile: String,
    pub unmounted: usize,
    pub mounted_files: usize,
    pub mounted_junctions: usize,
    pub patched_shvdn_ini: bool,
}

#[derive(Debug, Clone)]
pub struct CaptureReport {
    pub mod_name: String,
    pub dest_mods_dir: PathBuf,
    pub file_count: usize,
    pub has_openiv_asi: bool,
}

pub fn plan_sync(workspace: &Path, cfg: &Config, profile: &str) -> Result<SyncPlan> {
    let enabled_mods: Vec<String> = if profile.eq_ignore_ascii_case("vanilla") {
        Vec::new()
    } else {
        let prof = cfg.profiles.get(profile).ok_or_else(|| {
            anyhow::anyhow!(
                "unknown profile '{}' (defined profiles: {:?}, plus built-in 'vanilla')",
                profile,
                cfg.profiles.keys().collect::<Vec<_>>()
            )
        })?;
        prof.enable.clone()
    };

    // Collect every file contributed by enabled mods with case-insensitive collision checks
    // (critical on Windows NTFS where `Scripts/A.dll` and `scripts/a.dll` are the same file).
    let mut files_by_lower: BTreeMap<String, (String, PathBuf, String)> = BTreeMap::new();
    let mut top_dir_owners: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut top_dir_src: BTreeMap<String, (String, PathBuf)> = BTreeMap::new();

    for mod_name in &enabled_mods {
        let spec = cfg.mods.get(mod_name).ok_or_else(|| {
            anyhow::anyhow!("profile '{profile}' references unknown mod '{mod_name}'")
        })?;
        let stage = spec.stage_dir(workspace);
        if !stage.is_dir() {
            bail!(
                "stage directory for mod '{}' does not exist: {}",
                mod_name,
                stage.display()
            );
        }

        for entry in WalkDir::new(&stage) {
            let entry = entry?;
            let rel = entry.path().strip_prefix(&stage)?;
            if rel.as_os_str().is_empty() {
                continue;
            }
            let rel_str = normalize_rel(rel);
            let rel_lower = rel_str.to_ascii_lowercase();

            if let Some((top, _rest)) = rel_str.split_once('/') {
                let top_lower = top.to_ascii_lowercase();
                top_dir_owners
                    .entry(top_lower.clone())
                    .or_default()
                    .insert(mod_name.clone());
                top_dir_src
                    .entry(top_lower)
                    .or_insert_with(|| (top.to_string(), stage.join(top)));
            }

            if entry.file_type().is_file() {
                if let Some((existing_rel, _, existing_owner)) = files_by_lower.get(&rel_lower) {
                    if existing_owner != mod_name {
                        bail!(
                            "mod conflict on '{}': provided by both '{}' and '{}' (existing path '{}')",
                            rel_str,
                            existing_owner,
                            mod_name,
                            existing_rel
                        );
                    }
                }
                files_by_lower.insert(
                    rel_lower,
                    (rel_str, entry.path().to_path_buf(), mod_name.clone()),
                );
            }
        }
    }

    // Single-owner top-level directories (like multi-GB OpenIV `mods/` or `chaosmod/`)
    // are mounted as zero-copy NTFS junctions. We intentionally NEVER junction `scripts/`
    // so `gtamod dev` can safely drop compiled C# DLLs into `<game_dir>/scripts/` without
    // polluting another mod's workspace directory.
    let mut junction_dirs: BTreeSet<String> = BTreeSet::new();
    let mut actions: Vec<PlanAction> = Vec::new();

    for (top_lower, owners) in &top_dir_owners {
        if owners.len() == 1 && top_lower != "scripts" {
            if let Some((orig_name, src_dir)) = top_dir_src.get(top_lower) {
                if src_dir.is_dir() {
                    let owner = owners.iter().next().unwrap().clone();
                    junction_dirs.insert(top_lower.clone());
                    actions.push(PlanAction::MountJunction {
                        rel_path: orig_name.clone(),
                        src_dir: src_dir.clone(),
                        owner,
                    });
                }
            }
        }
    }

    for (_, (rel_str, src_file, owner)) in files_by_lower {
        if let Some((top, _)) = rel_str.split_once('/') {
            if junction_dirs.contains(&top.to_ascii_lowercase()) {
                continue;
            }
        }
        let force_copy = rel_str.eq_ignore_ascii_case("scripthookvdotnet.ini");
        actions.push(PlanAction::MountFile {
            rel_path: rel_str,
            src_file,
            owner,
            force_copy,
        });
    }

    // Check unmanaged collisions in the game directory BEFORE changing anything on disk.
    let state = MountState::load(workspace)?;
    let managed_lower: BTreeSet<String> = state
        .mounted
        .iter()
        .map(|m| m.rel_path.to_ascii_lowercase())
        .collect();
    let managed_junctions_lower: BTreeSet<String> = state
        .mounted
        .iter()
        .filter(|m| m.kind == MountedKind::Junction)
        .map(|m| m.rel_path.to_ascii_lowercase())
        .collect();

    for action in &actions {
        let rel = match action {
            PlanAction::MountJunction { rel_path, .. } => rel_path,
            PlanAction::MountFile { rel_path, .. } => rel_path,
        };
        let rel_lower = rel.to_ascii_lowercase();
        let top_lower = rel_lower.split('/').next().unwrap_or(&rel_lower);
        // If a top-level ancestor is currently a managed junction, the destination only
        // appears to exist through that junction and will disappear on unmount.
        if managed_junctions_lower.contains(top_lower) {
            continue;
        }
        let dst = rel_to_path(&cfg.game.dir, rel);
        let exists = dst.symlink_metadata().is_ok();
        if exists && !managed_lower.contains(&rel_lower) {
            if rel.eq_ignore_ascii_case("mods") {
                bail!(
                    "unmanaged '{}' already exists at {} — refusing to overwrite.\n\
                     hint: run `gtamod capture-mods <name>` to import your OpenIV mods/ folder into gtamod",
                    rel,
                    dst.display()
                );
            }
            bail!(
                "unmanaged file/directory '{}' already exists at {} — refusing to overwrite (move or delete it first)",
                rel,
                dst.display()
            );
        }
    }

    Ok(SyncPlan {
        profile: profile.to_string(),
        actions,
        unmounts_count: state.mounted.len(),
    })
}

pub fn apply_sync(workspace: &Path, cfg: &Config, profile: &str) -> Result<SyncSummary> {
    let plan = plan_sync(workspace, cfg, profile)?;
    let prev_state = MountState::load(workspace)?;
    let unmounted = unmount_state(&cfg.game.dir, &prev_state)?;

    let mut new_state = MountState {
        active_profile: if profile.eq_ignore_ascii_case("vanilla") {
            None
        } else {
            Some(profile.to_string())
        },
        mounted: Vec::new(),
    };
    let mut created_dirs: BTreeSet<String> = BTreeSet::new();
    let mut mounted_files = 0usize;
    let mut mounted_junctions = 0usize;

    let mount_res: Result<()> = (|| {
        for action in &plan.actions {
            match action {
                PlanAction::MountJunction {
                    rel_path,
                    src_dir,
                    owner,
                } => {
                    let dst = rel_to_path(&cfg.game.dir, rel_path);
                    platform::create_dir_link(src_dir, &dst)?;
                    new_state.mounted.push(MountedEntry {
                        rel_path: rel_path.clone(),
                        kind: MountedKind::Junction,
                        owner: owner.clone(),
                    });
                    mounted_junctions += 1;
                }
                PlanAction::MountFile {
                    rel_path,
                    src_file,
                    owner,
                    force_copy,
                } => {
                    ensure_tracked_parent_dirs(
                        &cfg.game.dir,
                        rel_path,
                        &mut created_dirs,
                        &mut new_state.mounted,
                    )?;
                    let dst = rel_to_path(&cfg.game.dir, rel_path);
                    if *force_copy {
                        fs::copy(src_file, &dst).with_context(|| {
                            format!("failed to copy {} -> {}", src_file.display(), dst.display())
                        })?;
                    } else {
                        platform::link_or_copy_file(src_file, &dst)?;
                    }
                    new_state.mounted.push(MountedEntry {
                        rel_path: rel_path.clone(),
                        kind: MountedKind::File,
                        owner: owner.clone(),
                    });
                    mounted_files += 1;
                }
            }
        }
        Ok(())
    })();

    // Always persist mounted state (even on partial failure) so the next sync cleanly unmounts.
    new_state.save(workspace)?;
    mount_res?;

    let patched_shvdn_ini = match &cfg.game.reload_key {
        Some(key) if !key.trim().is_empty() => patch_shvdn_reload_key(&cfg.game.dir, key.trim())?,
        _ => false,
    };

    Ok(SyncSummary {
        profile: plan.profile,
        unmounted,
        mounted_files,
        mounted_junctions,
        patched_shvdn_ini,
    })
}

fn ensure_tracked_parent_dirs(
    game_dir: &Path,
    rel_file: &str,
    seen: &mut BTreeSet<String>,
    mounted: &mut Vec<MountedEntry>,
) -> Result<()> {
    let parts: Vec<&str> = rel_file.split('/').collect();
    if parts.len() <= 1 {
        return Ok(());
    }
    let mut prefix = String::new();
    for part in &parts[..parts.len() - 1] {
        if !prefix.is_empty() {
            prefix.push('/');
        }
        prefix.push_str(part);
        let lower = prefix.to_ascii_lowercase();
        let abs = rel_to_path(game_dir, &prefix);
        if !abs.exists() {
            fs::create_dir_all(&abs)?;
            if seen.insert(lower) {
                mounted.push(MountedEntry {
                    rel_path: prefix.clone(),
                    kind: MountedKind::Dir,
                    owner: "gtamod".to_string(),
                });
            }
        }
    }
    Ok(())
}

fn unmount_state(game_dir: &Path, state: &MountState) -> Result<usize> {
    let mut removed = 0usize;
    for entry in state.mounted.iter().rev() {
        let abs = rel_to_path(game_dir, &entry.rel_path);
        match entry.kind {
            MountedKind::Junction => {
                if platform::is_dir_link(&abs) {
                    platform::remove_dir_link(&abs)?;
                    removed += 1;
                }
            }
            MountedKind::File => {
                if abs.symlink_metadata().is_ok() {
                    fs::remove_file(&abs)
                        .with_context(|| format!("failed to unmount {}", abs.display()))?;
                    removed += 1;
                }
            }
            MountedKind::Dir => {
                // Only remove directory if empty; never touch user-created files inside it.
                if abs.is_dir() && fs::remove_dir(&abs).is_ok() {
                    removed += 1;
                }
            }
        }
    }
    Ok(removed)
}

/// Ensures `ScriptHookVDotNet.ini` has a usable `ReloadKeyBinding` when it defaults to `None`.
/// Leaves any non-`None` user choice untouched.
pub fn patch_shvdn_reload_key(game_dir: &Path, key: &str) -> Result<bool> {
    let ini_path = find_file_ci(game_dir, "ScriptHookVDotNet.ini");
    let Some(ini_path) = ini_path else {
        return Ok(false);
    };
    let raw = fs::read_to_string(&ini_path)
        .with_context(|| format!("failed to read {}", ini_path.display()))?;
    let line_ending = if raw.contains("\r\n") { "\r\n" } else { "\n" };

    let mut found = false;
    let mut changed = false;
    let mut out_lines: Vec<String> = Vec::new();

    for line in raw.lines() {
        let trimmed = line.trim();
        if let Some((k, v)) = trimmed.split_once('=') {
            if k.trim().eq_ignore_ascii_case("ReloadKeyBinding") {
                found = true;
                if v.trim().eq_ignore_ascii_case("none") || v.trim().is_empty() {
                    out_lines.push(format!("ReloadKeyBinding={key}"));
                    changed = true;
                } else {
                    out_lines.push(line.to_string());
                }
                continue;
            }
        }
        out_lines.push(line.to_string());
    }

    if !found {
        out_lines.push(format!("ReloadKeyBinding={key}"));
        changed = true;
    }

    if changed {
        let mut rendered = out_lines.join(line_ending);
        rendered.push_str(line_ending);
        fs::write(&ini_path, rendered)
            .with_context(|| format!("failed to update {}", ini_path.display()))?;
    }

    Ok(changed)
}

/// Moves an unmanaged OpenIV `<GTA5_DIR>/mods/` directory into `<workspace>/mods/<name>/mods/`
/// so it becomes a clean, toggleable profile layer.
pub fn capture_mods_dir(workspace: &Path, cfg: &mut Config, name: &str) -> Result<CaptureReport> {
    validate_slug(name)?;

    let src_mods = cfg.game.dir.join("mods");
    if !src_mods.exists() {
        bail!("no OpenIV mods/ folder found at {}", src_mods.display());
    }
    if platform::is_dir_link(&src_mods) {
        bail!(
            "{} is already a junction/symlink managed by gtamod",
            src_mods.display()
        );
    }

    let state = MountState::load(workspace)?;
    if state
        .mounted
        .iter()
        .any(|e| e.rel_path.eq_ignore_ascii_case("mods"))
    {
        bail!(
            "mods/ is currently mounted by gtamod (profile {:?}); run `gtamod sync vanilla` first",
            state.active_profile
        );
    }

    let mod_rel = PathBuf::from("mods").join(name);
    let mod_pkg = workspace.join(&mod_rel);
    if mod_pkg.exists() {
        bail!("mod package already exists at {}", mod_pkg.display());
    }
    fs::create_dir_all(&mod_pkg)?;
    let dst_mods = mod_pkg.join("mods");

    // Instant atomic rename on same volume; verified copy + remove across volumes.
    if fs::rename(&src_mods, &dst_mods).is_err() {
        copy_dir_recursive(&src_mods, &dst_mods)?;
        let src_count = count_files(&src_mods)?;
        let dst_count = count_files(&dst_mods)?;
        if src_count != dst_count {
            bail!(
                "cross-volume copy verification failed (src={src_count} files, dst={dst_count} files); left {} untouched",
                src_mods.display()
            );
        }
        fs::remove_dir_all(&src_mods).with_context(|| {
            format!(
                "copied to {} but failed to remove {}",
                dst_mods.display(),
                src_mods.display()
            )
        })?;
    }

    let file_count = count_files(&dst_mods)?;
    let has_openiv_asi = find_file_ci(&cfg.game.dir, "OpenIV.asi").is_some();

    cfg.mods.insert(
        name.to_string(),
        ModSpec {
            path: mod_rel,
            stage: None,
            kind: ModKind::Mod,
        },
    );
    cfg.save(workspace)?;

    Ok(CaptureReport {
        mod_name: name.to_string(),
        dest_mods_dir: dst_mods,
        file_count,
        has_openiv_asi,
    })
}

pub fn find_file_ci(dir: &Path, filename: &str) -> Option<PathBuf> {
    let entries = fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        if entry
            .file_name()
            .to_string_lossy()
            .eq_ignore_ascii_case(filename)
            && entry.path().is_file()
        {
            return Some(entry.path());
        }
    }
    None
}

fn count_files(dir: &Path) -> Result<usize> {
    let mut n = 0usize;
    for entry in WalkDir::new(dir) {
        if entry?.file_type().is_file() {
            n += 1;
        }
    }
    Ok(n)
}

fn normalize_rel(rel: &Path) -> String {
    rel.components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn patches_shvdn_ini_only_when_none_or_missing() {
        let dir = tempfile::tempdir().unwrap();
        let ini = dir.path().join("ScriptHookVDotNet.ini");
        fs::write(&ini, "ConsoleKey=F4\r\nReloadKeyBinding=None\r\n").unwrap();

        assert!(patch_shvdn_reload_key(dir.path(), "Insert").unwrap());
        let text = fs::read_to_string(&ini).unwrap();
        assert!(text.contains("ReloadKeyBinding=Insert\r\n"));

        // Preserves custom key on subsequent runs.
        fs::write(&ini, "ReloadKeyBinding=F5\n").unwrap();
        assert!(!patch_shvdn_reload_key(dir.path(), "Insert").unwrap());
        assert_eq!(fs::read_to_string(&ini).unwrap(), "ReloadKeyBinding=F5\n");
    }
}
