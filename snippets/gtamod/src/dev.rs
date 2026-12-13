use crate::config::{validate_slug, Config, ModKind, ModSpec};
use anyhow::{bail, Context, Result};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

const CSPROJ_TMPL: &str = include_str!("../templates/Mod.csproj.tmpl");
const CS_TMPL: &str = include_str!("../templates/Mod.cs.tmpl");
const AGENTS_TMPL: &str = include_str!("../templates/MOD_AGENTS.md.tmpl");

#[derive(Debug, Clone)]
pub struct ScaffoldReport {
    pub mod_name: String,
    pub class_name: String,
    pub project_dir: PathBuf,
    pub csproj_path: PathBuf,
}

pub fn scaffold_mod(
    workspace: &Path,
    cfg: &mut Config,
    name: &str,
    with_lemonui: bool,
) -> Result<ScaffoldReport> {
    validate_slug(name)?;

    let class_name = to_pascal_ident(name);
    let mod_rel = PathBuf::from("mods").join(name);
    let mod_dir = workspace.join(&mod_rel);
    if mod_dir.exists() {
        bail!("mod directory already exists: {}", mod_dir.display());
    }

    let src_dir = mod_dir.join("src");
    let dist_scripts = mod_dir.join("dist").join("scripts");
    fs::create_dir_all(&src_dir)?;
    fs::create_dir_all(&dist_scripts)?;

    let extra_packages = if with_lemonui {
        "    <PackageReference Include=\"LemonUI.SHVDN3\" Version=\"2.2.0\" />\n"
    } else {
        ""
    };

    let csproj = CSPROJ_TMPL
        .replace("{{CLASS_NAME}}", &class_name)
        .replace("{{EXTRA_PACKAGES}}", extra_packages);
    let cs = CS_TMPL.replace("{{CLASS_NAME}}", &class_name);
    let agents = AGENTS_TMPL
        .replace("{{CLASS_NAME}}", &class_name)
        .replace("{{MOD_SLUG}}", name);

    let csproj_path = src_dir.join(format!("{class_name}.csproj"));
    fs::write(&csproj_path, csproj)?;
    fs::write(src_dir.join(format!("{class_name}.cs")), cs)?;
    fs::write(mod_dir.join("AGENTS.md"), agents)?;

    cfg.mods.insert(
        name.to_string(),
        ModSpec {
            path: mod_rel,
            stage: Some("dist".to_string()),
            kind: ModKind::Source,
        },
    );
    cfg.save(workspace)?;

    Ok(ScaffoldReport {
        mod_name: name.to_string(),
        class_name,
        project_dir: mod_dir,
        csproj_path,
    })
}

/// Runs `dotnet watch build` pushing compiled DLLs straight into `<GTA5_DIR>/scripts/`,
/// while concurrently tailing `<GTA5_DIR>/ScriptHookVDotNet.log`.
pub fn run_dev_loop(workspace: &Path, cfg: &Config, name: &str) -> Result<()> {
    let spec = cfg.mods.get(name).ok_or_else(|| {
        anyhow::anyhow!("unknown mod '{name}' (run `gtamod new-mod {name}` first)")
    })?;

    let mod_root = if spec.path.is_absolute() {
        spec.path.clone()
    } else {
        workspace.join(&spec.path)
    };
    let csproj = find_csproj(&mod_root.join("src"))
        .or_else(|| find_csproj(&mod_root))
        .ok_or_else(|| {
            anyhow::anyhow!(
                "no .csproj found under {} for mod '{name}'",
                mod_root.display()
            )
        })?;

    let scripts_dir = cfg.game.dir.join("scripts");
    fs::create_dir_all(&scripts_dir)?;

    let log_path = cfg.game.dir.join("ScriptHookVDotNet.log");
    let reload_key = cfg.game.reload_key.as_deref().unwrap_or("Insert");

    println!("Watching: {}", csproj.display());
    println!("Deploy  : {}", scripts_dir.display());
    println!("Log tail: {}", log_path.display());
    println!("Tip     : Save any .cs file -> press `{reload_key}` in GTA V to hot-reload.\n");

    let stop = Arc::new(AtomicBool::new(false));
    let stop_tail = Arc::clone(&stop);
    let tail_handle = thread::spawn(move || {
        tail_log_file(&log_path, &stop_tail);
    });

    let status = Command::new("dotnet")
        .arg("watch")
        .arg("build")
        .arg("--project")
        .arg(&csproj)
        .arg("--")
        .arg(format!("-p:GtaScriptsDir={}", scripts_dir.display()))
        .status()
        .context("failed to run `dotnet watch build` (is the .NET SDK installed and on PATH?)");

    stop.store(true, Ordering::Relaxed);
    let _ = tail_handle.join();

    let status = status?;
    if !status.success() {
        bail!("`dotnet watch build` exited with status {status}");
    }
    Ok(())
}

fn find_csproj(dir: &Path) -> Option<PathBuf> {
    let entries = fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let p = entry.path();
        if p.extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("csproj"))
        {
            return Some(p);
        }
    }
    None
}

/// Polls and tails `ScriptHookVDotNet.log`, handling delayed creation and log truncation
/// across GTA V restarts.
fn tail_log_file(log_path: &Path, stop: &AtomicBool) {
    let mut offset = fs::metadata(log_path).map(|m| m.len()).unwrap_or(0);
    while !stop.load(Ordering::Relaxed) {
        if let Ok(meta) = fs::metadata(log_path) {
            let len = meta.len();
            if len < offset {
                // Log truncated on game restart.
                offset = 0;
            }
            if len > offset {
                if let Ok(mut file) = File::open(log_path) {
                    if file.seek(SeekFrom::Start(offset)).is_ok() {
                        let mut reader = BufReader::new(file);
                        let mut line = String::new();
                        while let Ok(n) = reader.read_line(&mut line) {
                            if n == 0 {
                                break;
                            }
                            offset += n as u64;
                            let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
                            if trimmed.contains("[ERROR]") || trimmed.contains("Exception") {
                                eprintln!("[SHVDN!] {trimmed}");
                            } else {
                                println!("[SHVDN ] {trimmed}");
                            }
                            line.clear();
                        }
                    }
                }
            }
        }
        thread::sleep(Duration::from_millis(250));
    }
}

pub fn to_pascal_ident(slug: &str) -> String {
    let mut out = String::new();
    for part in slug.split(|c: char| !c.is_ascii_alphanumeric()) {
        if part.is_empty() {
            continue;
        }
        let mut chars = part.chars();
        if let Some(first) = chars.next() {
            out.push(first.to_ascii_uppercase());
            out.push_str(chars.as_str());
        }
    }
    if out.is_empty() || out.chars().next().unwrap().is_ascii_digit() {
        out.insert_str(0, "Mod");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_slugs_to_valid_csharp_identifiers() {
        assert_eq!(to_pascal_ident("super-jump"), "SuperJump");
        assert_eq!(to_pascal_ident("my_chaos_mod"), "MyChaosMod");
        assert_eq!(to_pascal_ident("99-balloons"), "Mod99Balloons");
    }
}
