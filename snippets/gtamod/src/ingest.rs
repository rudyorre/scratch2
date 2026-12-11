use crate::config::{validate_slug, Config, ModKind, ModSpec};
use anyhow::{bail, Context, Result};
use std::fs::{self, File};
use std::io;
use std::path::{Path, PathBuf};
use walkdir::WalkDir;
use zip::ZipArchive;

const KNOWN_GAME_DIRS: &[&str] = &[
    "scripts", "mods", "chaosmod", "lml", "plugins", "update", "x64",
];

const FRAMEWORK_FILES: &[&str] = &[
    "scripthookv.dll",
    "dinput8.dll",
    "scripthookvdotnet.asi",
    "openiv.asi",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LayoutMode {
    Auto,
    Root,
    Scripts,
    Mods,
}

#[derive(Debug, Clone)]
pub struct IngestReport {
    pub mod_name: String,
    pub dest_dir: PathBuf,
    pub layout_used: LayoutMode,
    pub kind: ModKind,
    pub file_count: usize,
}

pub fn ingest_mod(
    workspace: &Path,
    cfg: &mut Config,
    name: &str,
    source: &Path,
    mode: LayoutMode,
    force: bool,
) -> Result<IngestReport> {
    validate_slug(name)?;
    if !source.exists() {
        bail!("source path does not exist: {}", source.display());
    }

    let mod_rel = PathBuf::from("mods").join(name);
    let mod_dest = workspace.join(&mod_rel);
    if mod_dest.exists() {
        if !force {
            bail!(
                "mod directory already exists: {} (pass --force to replace)",
                mod_dest.display()
            );
        }
        fs::remove_dir_all(&mod_dest)
            .with_context(|| format!("failed to clear {}", mod_dest.display()))?;
    }

    // Extract / copy into a staging tempdir first so failed/unsafe archives leave no mess.
    let stage_tmp = workspace.join(".gtamod").join("tmp-ingest");
    if stage_tmp.exists() {
        fs::remove_dir_all(&stage_tmp)?;
    }
    fs::create_dir_all(&stage_tmp)?;

    let extract_res = if source.is_file() {
        extract_zip_safely(source, &stage_tmp)
    } else if source.is_dir() {
        copy_dir_recursive(source, &stage_tmp)
    } else {
        bail!("unsupported source type: {}", source.display());
    };
    if let Err(e) = extract_res {
        let _ = fs::remove_dir_all(&stage_tmp);
        return Err(e);
    }

    let payload_root = unwrap_archive_root(&stage_tmp)?;
    let layout_used = match mode {
        LayoutMode::Auto => detect_layout(&payload_root)?,
        explicit => explicit,
    };

    let target_sub = match layout_used {
        LayoutMode::Root | LayoutMode::Auto => mod_dest.clone(),
        LayoutMode::Scripts => {
            if has_only_named_dir(&payload_root, "scripts")? {
                mod_dest.clone()
            } else {
                mod_dest.join("scripts")
            }
        }
        LayoutMode::Mods => {
            if has_only_named_dir(&payload_root, "mods")? {
                mod_dest.clone()
            } else {
                mod_dest.join("mods")
            }
        }
    };
    fs::create_dir_all(&target_sub)?;
    copy_dir_recursive(&payload_root, &target_sub)?;
    let _ = fs::remove_dir_all(&stage_tmp);

    let (file_count, is_framework) = inspect_installed_mod(&mod_dest)?;
    let kind = if is_framework {
        ModKind::Framework
    } else {
        ModKind::Mod
    };

    cfg.mods.insert(
        name.to_string(),
        ModSpec {
            path: mod_rel,
            stage: None,
            kind,
        },
    );
    cfg.save(workspace)?;

    Ok(IngestReport {
        mod_name: name.to_string(),
        dest_dir: mod_dest,
        layout_used,
        kind,
        file_count,
    })
}

/// Extracts a ZIP archive while rejecting zip-slip traversal paths and symlinks.
fn extract_zip_safely(zip_path: &Path, dst_dir: &Path) -> Result<()> {
    let file =
        File::open(zip_path).with_context(|| format!("failed to open {}", zip_path.display()))?;
    let mut archive = ZipArchive::new(file)
        .with_context(|| format!("{} is not a valid zip archive", zip_path.display()))?;

    for i in 0..archive.len() {
        let mut entry = archive.by_index(i)?;
        if entry.is_symlink() {
            bail!(
                "refusing to extract symlink entry '{}' from {}",
                entry.name(),
                zip_path.display()
            );
        }
        let Some(rel) = entry.enclosed_name() else {
            bail!(
                "refusing unsafe zip path (zip-slip) '{}' in {}",
                entry.name(),
                zip_path.display()
            );
        };
        let out_path = dst_dir.join(rel);
        if entry.is_dir() {
            fs::create_dir_all(&out_path)?;
        } else {
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent)?;
            }
            let mut out = File::create(&out_path)?;
            io::copy(&mut entry, &mut out)?;
        }
    }
    Ok(())
}

/// Unwraps outer archive wrapper folders (e.g., `ChaosModV_2.1.2/` or `ScriptHookV_1.0/bin/`)
/// while keeping genuine GTA V folders (`scripts/`, `mods/`, `chaosmod/`, etc.) intact.
fn unwrap_archive_root(root: &Path) -> Result<PathBuf> {
    let mut cur = root.to_path_buf();
    for _ in 0..3 {
        let entries: Vec<_> = fs::read_dir(&cur)?
            .filter_map(|e| e.ok())
            .filter(|e| {
                let name = e.file_name().to_string_lossy().to_string();
                name != "__MACOSX" && name != ".DS_Store"
            })
            .collect();

        // Case 1: Single non-game directory wraps the entire archive.
        if entries.len() == 1 && entries[0].file_type()?.is_dir() {
            let name = entries[0]
                .file_name()
                .to_string_lossy()
                .to_ascii_lowercase();
            if !KNOWN_GAME_DIRS.contains(&name.as_str()) {
                cur = entries[0].path();
                continue;
            }
        }

        // Case 2: Official ScriptHookV-style zip (`bin/` alongside `readme.txt`).
        let bin_dir = entries.iter().find(|e| {
            e.file_type().map(|t| t.is_dir()).unwrap_or(false)
                && e.file_name().to_string_lossy().eq_ignore_ascii_case("bin")
        });
        let has_top_level_code = entries.iter().any(|e| {
            let n = e.file_name().to_string_lossy().to_ascii_lowercase();
            n.ends_with(".dll") || n.ends_with(".asi") || n.ends_with(".cs")
        });
        if let Some(bin) = bin_dir {
            if !has_top_level_code && dir_contains_root_hook(&bin.path())? {
                cur = bin.path();
                continue;
            }
        }

        break;
    }
    Ok(cur)
}

fn has_only_named_dir(dir: &Path, expected: &str) -> Result<bool> {
    let entries: Vec<_> = fs::read_dir(dir)?.filter_map(|e| e.ok()).collect();
    Ok(entries.len() == 1
        && entries[0].file_type()?.is_dir()
        && entries[0]
            .file_name()
            .to_string_lossy()
            .eq_ignore_ascii_case(expected))
}

fn dir_contains_root_hook(dir: &Path) -> Result<bool> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if name.ends_with(".asi") || FRAMEWORK_FILES.contains(&name.as_str()) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn detect_layout(dir: &Path) -> Result<LayoutMode> {
    let mut has_script_payload = false;
    let mut has_other_payload = false;

    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if entry.file_type()?.is_dir() {
            if KNOWN_GAME_DIRS.contains(&name.as_str()) {
                return Ok(LayoutMode::Root);
            }
            has_other_payload = true;
            continue;
        }
        if name.ends_with(".asi") || FRAMEWORK_FILES.contains(&name.as_str()) {
            return Ok(LayoutMode::Root);
        }
        if name.ends_with(".cs") || name.ends_with(".vb") || name.ends_with(".dll") {
            has_script_payload = true;
        } else if name.ends_with(".txt") || name.ends_with(".md") || name.ends_with(".ini") {
            // Documentation or script config; doesn't force Root on its own.
        } else {
            has_other_payload = true;
        }
    }

    if has_script_payload && !has_other_payload {
        Ok(LayoutMode::Scripts)
    } else {
        Ok(LayoutMode::Root)
    }
}

fn inspect_installed_mod(dir: &Path) -> Result<(usize, bool)> {
    let mut count = 0usize;
    let mut is_framework = false;
    for entry in WalkDir::new(dir) {
        let entry = entry?;
        if entry.file_type().is_file() {
            count += 1;
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if FRAMEWORK_FILES.contains(&name.as_str()) {
                is_framework = true;
            }
        }
    }
    Ok((count, is_framework))
}

pub fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<()> {
    for entry in WalkDir::new(src) {
        let entry = entry?;
        let rel = entry.path().strip_prefix(src)?;
        if rel.as_os_str().is_empty() {
            continue;
        }
        let target = dst.join(rel);
        if entry.file_type().is_dir() {
            fs::create_dir_all(&target)?;
        } else if entry.file_type().is_file() {
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}
