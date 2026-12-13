use anyhow::{bail, Context, Result};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

pub const FIREWALL_RULE_PREFIX: &str = "gtamod-offline";

#[derive(Debug, Clone)]
pub struct FirewallRuleSpec {
    pub name: String,
    pub program: PathBuf,
}

/// Discovers the Steam installation root on Windows via Registry, falling back to common paths.
pub fn find_steam_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
        use winreg::RegKey;

        if let Ok(key) = RegKey::predef(HKEY_CURRENT_USER).open_subkey(r"Software\Valve\Steam") {
            if let Ok(path) = key.get_value::<String, _>("SteamPath") {
                let p = PathBuf::from(path);
                if p.is_dir() {
                    return Some(p);
                }
            }
        }
        if let Ok(key) =
            RegKey::predef(HKEY_LOCAL_MACHINE).open_subkey(r"SOFTWARE\WOW6432Node\Valve\Steam")
        {
            if let Ok(path) = key.get_value::<String, _>("InstallPath") {
                let p = PathBuf::from(path);
                if p.is_dir() {
                    return Some(p);
                }
            }
        }
        for candidate in [r"C:\Program Files (x86)\Steam", r"C:\Steam", r"D:\Steam"] {
            let p = PathBuf::from(candidate);
            if p.join("steam.exe").is_file() {
                return Some(p);
            }
        }
        None
    }

    #[cfg(not(windows))]
    {
        None
    }
}

/// Creates a directory junction on Windows (works across NTFS volumes without Admin/UAC)
/// or a symlink on Unix (for cross-platform testing).
pub fn create_dir_link(target: &Path, link: &Path) -> Result<()> {
    let abs_target = fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
    #[cfg(windows)]
    {
        // Strip extended-length `\\?\` prefix if present; some legacy Win32 loaders dislike it.
        let clean_str = abs_target.to_string_lossy();
        let clean_target = PathBuf::from(clean_str.strip_prefix(r"\\?\").unwrap_or(&clean_str));
        junction::create(&clean_target, link).with_context(|| {
            format!(
                "failed to create NTFS junction {} -> {}",
                link.display(),
                clean_target.display()
            )
        })
    }
    #[cfg(not(windows))]
    {
        std::os::unix::fs::symlink(&abs_target, link).with_context(|| {
            format!(
                "failed to create symlink {} -> {}",
                link.display(),
                abs_target.display()
            )
        })
    }
}

/// Removes ONLY the directory junction / symlink itself, never traversing into the target.
pub fn remove_dir_link(link: &Path) -> Result<()> {
    #[cfg(windows)]
    {
        if !junction::exists(link).unwrap_or(false) {
            bail!(
                "refusing to remove {}: expected NTFS junction, found non-junction path",
                link.display()
            );
        }
        junction::delete(link)
            .with_context(|| format!("failed to delete NTFS junction {}", link.display()))?;
        // junction::delete removes the reparse point leaving an empty directory on some versions.
        if link.exists() {
            fs::remove_dir(link)
                .with_context(|| format!("failed to remove junction dir {}", link.display()))?;
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let meta = fs::symlink_metadata(link)
            .with_context(|| format!("failed to lstat {}", link.display()))?;
        if !meta.file_type().is_symlink() {
            bail!(
                "refusing to remove {}: expected symlink, found non-symlink path",
                link.display()
            );
        }
        fs::remove_file(link)
            .with_context(|| format!("failed to remove symlink {}", link.display()))
    }
}

pub fn is_dir_link(path: &Path) -> bool {
    #[cfg(windows)]
    {
        junction::exists(path).unwrap_or(false)
    }
    #[cfg(not(windows))]
    {
        fs::symlink_metadata(path)
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false)
    }
}

/// Hardlinks a file when on the same volume (instant, zero extra disk space, no Admin),
/// falling back to copy across volumes or filesystems that reject hardlinks.
pub fn link_or_copy_file(src: &Path, dst: &Path) -> Result<()> {
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)?;
    }
    match fs::hard_link(src, dst) {
        Ok(()) => Ok(()),
        Err(_) => {
            fs::copy(src, dst).with_context(|| {
                format!("failed to copy {} -> {}", src.display(), dst.display())
            })?;
            Ok(())
        }
    }
}

/// Computes the Windows Defender Firewall outbound rules used during an offline pin window.
pub fn offline_firewall_rules(game_dir: &Path) -> Vec<FirewallRuleSpec> {
    let mut rules = Vec::new();
    for (slug, rel) in [("gta5", "GTA5.exe"), ("playgtav", "PlayGTAV.exe")] {
        let p = game_dir.join(rel);
        if p.exists() {
            rules.push(FirewallRuleSpec {
                name: format!("{FIREWALL_RULE_PREFIX}-{slug}"),
                program: p,
            });
        }
    }

    // Rockstar Games Launcher executables (Registry install folder + default path).
    let mut rgl_dirs: Vec<PathBuf> = Vec::new();
    #[cfg(windows)]
    {
        use winreg::enums::HKEY_LOCAL_MACHINE;
        use winreg::RegKey;
        if let Ok(key) = RegKey::predef(HKEY_LOCAL_MACHINE)
            .open_subkey(r"SOFTWARE\WOW6432Node\Rockstar Games\Launcher")
        {
            if let Ok(folder) = key.get_value::<String, _>("InstallFolder") {
                rgl_dirs.push(PathBuf::from(folder));
            }
        }
    }
    let default_rgl = PathBuf::from(r"C:\Program Files\Rockstar Games\Launcher");
    if !rgl_dirs.iter().any(|p| p == &default_rgl) {
        rgl_dirs.push(default_rgl);
    }

    for dir in rgl_dirs {
        for (slug, exe) in [
            ("rgl-launcher", "Launcher.exe"),
            ("rgl-patcher", "LauncherPatcher.exe"),
        ] {
            let p = dir.join(exe);
            if p.exists() && !rules.iter().any(|r| r.name.ends_with(slug)) {
                rules.push(FirewallRuleSpec {
                    name: format!("{FIREWALL_RULE_PREFIX}-{slug}"),
                    program: p,
                });
            }
        }
    }

    rules
}

pub fn set_offline_firewall(enable: bool, game_dir: &Path, dry_run: bool) -> Result<Vec<String>> {
    let rules = offline_firewall_rules(game_dir);
    let mut commands = Vec::new();

    if enable {
        if rules.is_empty() {
            bail!(
                "no target executables found in {} to add firewall rules for",
                game_dir.display()
            );
        }
        for rule in &rules {
            let args = vec![
                "advfirewall".to_string(),
                "firewall".to_string(),
                "add".to_string(),
                "rule".to_string(),
                format!("name={}", rule.name),
                "dir=out".to_string(),
                "action=block".to_string(),
                format!("program={}", rule.program.display()),
                "enable=yes".to_string(),
            ];
            commands.push(format!("netsh {}", args.join(" ")));
            if !dry_run {
                run_netsh(&args)?;
            }
        }
    } else {
        // Delete all known rule names (idempotent even if some weren't created).
        for slug in ["gta5", "playgtav", "rgl-launcher", "rgl-patcher"] {
            let name = format!("{FIREWALL_RULE_PREFIX}-{slug}");
            let args = vec![
                "advfirewall".to_string(),
                "firewall".to_string(),
                "delete".to_string(),
                "rule".to_string(),
                format!("name={name}"),
            ];
            commands.push(format!("netsh {}", args.join(" ")));
            if !dry_run {
                let _ = run_netsh(&args);
            }
        }
    }

    Ok(commands)
}

pub fn query_offline_firewall_active() -> Option<bool> {
    #[cfg(windows)]
    {
        let out = Command::new("netsh")
            .args([
                "advfirewall",
                "firewall",
                "show",
                "rule",
                &format!("name={FIREWALL_RULE_PREFIX}-gta5"),
            ])
            .output()
            .ok()?;
        Some(out.status.success())
    }
    #[cfg(not(windows))]
    {
        None
    }
}

fn run_netsh(args: &[String]) -> Result<()> {
    #[cfg(not(windows))]
    {
        let _ = args;
        bail!("Windows Firewall commands require Windows (use `--dry-run` to inspect commands)");
    }
    #[cfg(windows)]
    {
        let output = Command::new("netsh")
            .args(args)
            .output()
            .context("failed to invoke netsh")?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let stdout = String::from_utf8_lossy(&output.stdout);
            bail!(
                "netsh failed (Windows Firewall changes require an elevated Administrator terminal):\n{}{}",
                stdout,
                stderr
            );
        }
        Ok(())
    }
}

pub fn build_launch_command(
    steam_dir: Option<&Path>,
    game_dir: &Path,
    app_id: u32,
    args: &[String],
    direct: bool,
) -> (PathBuf, Vec<String>) {
    if !direct {
        if let Some(steam) = steam_dir {
            let steam_exe = steam.join("steam.exe");
            let mut argv = vec!["-applaunch".to_string(), app_id.to_string()];
            argv.extend(args.iter().cloned());
            return (steam_exe, argv);
        }
    }
    let play = game_dir.join("PlayGTAV.exe");
    let exe = if play.is_file() {
        play
    } else {
        game_dir.join("GTA5.exe")
    };
    (exe, args.to_vec())
}

pub fn spawn_game(
    steam_dir: Option<&Path>,
    game_dir: &Path,
    app_id: u32,
    args: &[String],
    direct: bool,
    dry_run: bool,
) -> Result<(PathBuf, Vec<String>)> {
    let (exe, argv) = build_launch_command(steam_dir, game_dir, app_id, args, direct);
    if dry_run {
        return Ok((exe, argv));
    }
    if !exe.exists() {
        bail!("launch executable not found: {}", exe.display());
    }
    Command::new(&exe)
        .args(&argv)
        .current_dir(game_dir)
        .spawn()
        .with_context(|| format!("failed to launch {}", exe.display()))?;
    Ok((exe, argv))
}
