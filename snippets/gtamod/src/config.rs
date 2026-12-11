use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const CONFIG_FILE: &str = "gtamod.toml";
pub const INTERNAL_DIR: &str = ".gtamod";
pub const STATE_FILE: &str = "state.toml";
pub const PINS_DIR: &str = "pins";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Config {
    pub game: GameConfig,
    #[serde(default)]
    pub mods: BTreeMap<String, ModSpec>,
    #[serde(default)]
    pub profiles: BTreeMap<String, ProfileSpec>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GameConfig {
    pub dir: PathBuf,
    #[serde(default)]
    pub steam_dir: Option<PathBuf>,
    #[serde(default = "default_app_id")]
    pub app_id: u32,
    #[serde(default)]
    pub pinned_version: Option<String>,
    #[serde(default)]
    pub default_profile: Option<String>,
    #[serde(default)]
    pub offline: bool,
    #[serde(default = "default_reload_key")]
    pub reload_key: Option<String>,
    #[serde(default)]
    pub extra_args: Vec<String>,
}

fn default_app_id() -> u32 {
    crate::steam::GTAV_LEGACY_APP_ID
}

fn default_reload_key() -> Option<String> {
    Some("Insert".to_string())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ModKind {
    Framework,
    #[default]
    Mod,
    Source,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModSpec {
    pub path: PathBuf,
    #[serde(default)]
    pub stage: Option<String>,
    #[serde(default)]
    pub kind: ModKind,
}

impl ModSpec {
    pub fn stage_dir(&self, workspace: &Path) -> PathBuf {
        let base = if self.path.is_absolute() {
            self.path.clone()
        } else {
            workspace.join(&self.path)
        };
        match &self.stage {
            Some(sub) => base.join(sub),
            None => base,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ProfileSpec {
    #[serde(default)]
    pub enable: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MountedKind {
    File,
    Junction,
    Dir,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MountedEntry {
    pub rel_path: String,
    pub kind: MountedKind,
    pub owner: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct MountState {
    #[serde(default)]
    pub active_profile: Option<String>,
    #[serde(default)]
    pub mounted: Vec<MountedEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PinnedFile {
    pub rel_path: String,
    pub sha256: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PinManifest {
    pub version: String,
    #[serde(default)]
    pub steam_buildid: Option<String>,
    pub created_utc: String,
    pub files: Vec<PinnedFile>,
}

impl Config {
    pub fn load(workspace: &Path) -> Result<Self> {
        let path = workspace.join(CONFIG_FILE);
        let raw = fs::read_to_string(&path)
            .with_context(|| format!("failed to read {}", path.display()))?;
        toml::from_str(&raw).with_context(|| format!("failed to parse {}", path.display()))
    }

    pub fn save(&self, workspace: &Path) -> Result<()> {
        let path = workspace.join(CONFIG_FILE);
        let content = toml::to_string_pretty(self).context("failed to serialize gtamod.toml")?;
        fs::write(&path, content).with_context(|| format!("failed to write {}", path.display()))
    }
}

impl MountState {
    pub fn path(workspace: &Path) -> PathBuf {
        workspace.join(INTERNAL_DIR).join(STATE_FILE)
    }

    pub fn load(workspace: &Path) -> Result<Self> {
        let path = Self::path(workspace);
        if !path.exists() {
            return Ok(Self::default());
        }
        let raw = fs::read_to_string(&path)
            .with_context(|| format!("failed to read {}", path.display()))?;
        toml::from_str(&raw).with_context(|| format!("failed to parse {}", path.display()))
    }

    pub fn save(&self, workspace: &Path) -> Result<()> {
        let path = Self::path(workspace);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let content = toml::to_string_pretty(self).context("failed to serialize state.toml")?;
        fs::write(&path, content).with_context(|| format!("failed to write {}", path.display()))
    }
}

pub fn pins_root(workspace: &Path) -> PathBuf {
    workspace.join(INTERNAL_DIR).join(PINS_DIR)
}

pub fn find_workspace_root(explicit: Option<&Path>) -> Result<PathBuf> {
    if let Some(dir) = explicit {
        if dir.join(CONFIG_FILE).is_file() {
            return Ok(dir.to_path_buf());
        }
        bail!(
            "no {} found in {} (run `gtamod init` first)",
            CONFIG_FILE,
            dir.display()
        );
    }

    let cwd = std::env::current_dir().context("failed to get current directory")?;
    let mut cur = cwd.as_path();
    loop {
        if cur.join(CONFIG_FILE).is_file() {
            return Ok(cur.to_path_buf());
        }
        match cur.parent() {
            Some(parent) => cur = parent,
            None => bail!(
                "no {} found in {} or any parent directory (run `gtamod init` first)",
                CONFIG_FILE,
                cwd.display()
            ),
        }
    }
}

pub fn validate_slug(name: &str) -> Result<()> {
    if name.is_empty() {
        bail!("name cannot be empty");
    }
    if name.eq_ignore_ascii_case("vanilla") {
        bail!("'vanilla' is a reserved built-in profile name");
    }
    if !name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        bail!(
            "invalid name '{}': use only ASCII letters, digits, '-' or '_'",
            name
        );
    }
    Ok(())
}

/// Formats the current UTC wall clock time as RFC 3339 without external datetime dependencies.
pub fn utc_now_iso8601() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    format_unix_utc(secs)
}

pub fn format_unix_utc(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let sod = secs % 86_400;
    let hour = sod / 3_600;
    let min = (sod % 3_600) / 60;
    let sec = sod % 60;

    // Howard Hinnant's civil-from-days algorithm (Gregorian calendar).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };

    format!("{y:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}Z")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_known_utc_timestamps() {
        assert_eq!(format_unix_utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(format_unix_utc(1_700_000_000), "2023-11-14T22:13:20Z");
    }

    #[test]
    fn rejects_bad_slugs() {
        assert!(validate_slug("chaos-mod").is_ok());
        assert!(validate_slug("mod_1").is_ok());
        assert!(validate_slug("vanilla").is_err());
        assert!(validate_slug("../escape").is_err());
        assert!(validate_slug("has space").is_err());
        assert!(validate_slug("").is_err());
    }
}
