use anyhow::{bail, Context, Result};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

pub const GTAV_LEGACY_APP_ID: u32 = 271590;
pub const GTAV_LEGACY_DIR_NAME: &str = "Grand Theft Auto V";

#[derive(Debug, Clone)]
pub struct SteamDiscovery {
    pub steam_dir: Option<PathBuf>,
    pub game_dir: PathBuf,
    pub manifest_path: Option<PathBuf>,
}

#[derive(Debug, Clone)]
pub struct AppManifestInfo {
    pub app_id: u32,
    pub buildid: Option<String>,
    pub state_flags: Option<u32>,
    pub installdir: Option<String>,
    pub auto_update_behavior: Option<u32>,
    pub read_only: bool,
}

#[derive(Debug, Clone)]
pub enum VdfValue {
    Str(String),
    Map(BTreeMap<String, VdfValue>),
}

impl VdfValue {
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::Str(s) => Some(s),
            Self::Map(_) => None,
        }
    }

    pub fn as_map(&self) -> Option<&BTreeMap<String, VdfValue>> {
        match self {
            Self::Map(m) => Some(m),
            Self::Str(_) => None,
        }
    }

    pub fn get_ci(&self, key: &str) -> Option<&VdfValue> {
        let map = self.as_map()?;
        map.iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(key))
            .map(|(_, v)| v)
    }
}

/// Minimal recursive-descent parser for Valve KeyValues (`.vdf` / `.acf`) text files.
pub fn parse_vdf(input: &str) -> Result<VdfValue> {
    let tokens = tokenize_vdf(input)?;
    let mut idx = 0;
    let map = parse_vdf_map(&tokens, &mut idx, false)?;
    Ok(VdfValue::Map(map))
}

#[derive(Debug, PartialEq, Eq)]
enum Tok {
    Str(String),
    LBrace,
    RBrace,
}

fn tokenize_vdf(input: &str) -> Result<Vec<Tok>> {
    let mut out = Vec::new();
    let mut chars = input.chars().peekable();

    while let Some(&c) = chars.peek() {
        if c.is_whitespace() || c == '\u{feff}' {
            chars.next();
            continue;
        }
        if c == '/' {
            chars.next();
            if chars.peek() == Some(&'/') {
                for ch in chars.by_ref() {
                    if ch == '\n' {
                        break;
                    }
                }
                continue;
            }
            bail!("unexpected '/' in VDF");
        }
        match c {
            '{' => {
                chars.next();
                out.push(Tok::LBrace);
            }
            '}' => {
                chars.next();
                out.push(Tok::RBrace);
            }
            '"' => {
                chars.next();
                let mut s = String::new();
                let mut closed = false;
                while let Some(ch) = chars.next() {
                    if ch == '\\' {
                        if let Some(esc) = chars.next() {
                            match esc {
                                'n' => s.push('\n'),
                                't' => s.push('\t'),
                                '\\' => s.push('\\'),
                                '"' => s.push('"'),
                                other => {
                                    s.push('\\');
                                    s.push(other);
                                }
                            }
                        }
                    } else if ch == '"' {
                        closed = true;
                        break;
                    } else {
                        s.push(ch);
                    }
                }
                if !closed {
                    bail!("unterminated string in VDF");
                }
                out.push(Tok::Str(s));
            }
            _ => {
                let mut s = String::new();
                while let Some(&ch) = chars.peek() {
                    if ch.is_whitespace() || ch == '{' || ch == '}' || ch == '"' {
                        break;
                    }
                    s.push(ch);
                    chars.next();
                }
                out.push(Tok::Str(s));
            }
        }
    }

    Ok(out)
}

fn parse_vdf_map(
    tokens: &[Tok],
    idx: &mut usize,
    expect_rbrace: bool,
) -> Result<BTreeMap<String, VdfValue>> {
    let mut map = BTreeMap::new();
    while *idx < tokens.len() {
        match &tokens[*idx] {
            Tok::RBrace => {
                if !expect_rbrace {
                    bail!("unexpected '}}' in VDF");
                }
                *idx += 1;
                return Ok(map);
            }
            Tok::Str(key) => {
                let key = key.clone();
                *idx += 1;
                if *idx >= tokens.len() {
                    bail!("expected value for VDF key '{key}'");
                }
                let val = match &tokens[*idx] {
                    Tok::Str(v) => {
                        let v = v.clone();
                        *idx += 1;
                        VdfValue::Str(v)
                    }
                    Tok::LBrace => {
                        *idx += 1;
                        VdfValue::Map(parse_vdf_map(tokens, idx, true)?)
                    }
                    Tok::RBrace => bail!("unexpected '}}' after VDF key '{key}'"),
                };
                map.insert(key, val);
            }
            Tok::LBrace => bail!("unexpected '{{' without key in VDF"),
        }
    }
    if expect_rbrace {
        bail!("unclosed '{{' in VDF");
    }
    Ok(map)
}

pub fn parse_library_folders(vdf_text: &str) -> Result<Vec<PathBuf>> {
    let root = parse_vdf(vdf_text)?;
    let Some(lf) = root.get_ci("libraryfolders").and_then(|v| v.as_map()) else {
        return Ok(Vec::new());
    };
    let mut paths = Vec::new();
    for (k, v) in lf {
        if !k.chars().all(|c| c.is_ascii_digit()) {
            continue;
        }
        match v {
            VdfValue::Str(p) => paths.push(PathBuf::from(p)),
            VdfValue::Map(_) => {
                if let Some(p) = v.get_ci("path").and_then(|x| x.as_str()) {
                    paths.push(PathBuf::from(p));
                }
            }
        }
    }
    Ok(paths)
}

pub fn parse_app_manifest(path: &Path) -> Result<AppManifestInfo> {
    let raw =
        fs::read_to_string(path).with_context(|| format!("failed to read {}", path.display()))?;
    let meta = fs::metadata(path)?;
    let root = parse_vdf(&raw).with_context(|| format!("failed to parse {}", path.display()))?;
    let app_state = root
        .get_ci("AppState")
        .ok_or_else(|| anyhow::anyhow!("missing AppState block in {}", path.display()))?;

    let app_id = app_state
        .get_ci("appid")
        .and_then(|v| v.as_str())
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(GTAV_LEGACY_APP_ID);

    Ok(AppManifestInfo {
        app_id,
        buildid: app_state
            .get_ci("buildid")
            .and_then(|v| v.as_str())
            .map(ToOwned::to_owned),
        state_flags: app_state
            .get_ci("StateFlags")
            .and_then(|v| v.as_str())
            .and_then(|s| s.parse::<u32>().ok()),
        installdir: app_state
            .get_ci("installdir")
            .and_then(|v| v.as_str())
            .map(ToOwned::to_owned),
        auto_update_behavior: app_state
            .get_ci("AutoUpdateBehavior")
            .and_then(|v| v.as_str())
            .and_then(|s| s.parse::<u32>().ok()),
        read_only: meta.permissions().readonly(),
    })
}

/// Resolves `<steam_library>/steamapps/appmanifest_<app_id>.acf` from a game directory
/// (`<steam_library>/steamapps/common/<Game>`).
pub fn manifest_path_for_game(game_dir: &Path, app_id: u32) -> Option<PathBuf> {
    let common = game_dir.parent()?;
    if !common
        .file_name()
        .is_some_and(|n| n.to_string_lossy().eq_ignore_ascii_case("common"))
    {
        return None;
    }
    let steamapps = common.parent()?;
    let candidate = steamapps.join(format!("appmanifest_{app_id}.acf"));
    candidate.is_file().then_some(candidate)
}

pub fn discover_gtav_legacy(steam_override: Option<&Path>) -> Result<SteamDiscovery> {
    let steam_dir = steam_override
        .map(Path::to_path_buf)
        .or_else(crate::platform::find_steam_dir);

    let Some(steam_dir) = steam_dir else {
        bail!(
            "could not auto-detect Steam installation; pass `--game-dir <path-to-Grand-Theft-Auto-V>`"
        );
    };

    let mut libraries = vec![steam_dir.clone()];
    let vdf_path = steam_dir.join("steamapps").join("libraryfolders.vdf");
    if vdf_path.is_file() {
        if let Ok(raw) = fs::read_to_string(&vdf_path) {
            if let Ok(extra) = parse_library_folders(&raw) {
                for lib in extra {
                    if !libraries.iter().any(|p| p == &lib) {
                        libraries.push(lib);
                    }
                }
            }
        }
    }

    for lib in &libraries {
        let steamapps = lib.join("steamapps");
        let manifest = steamapps.join(format!("appmanifest_{GTAV_LEGACY_APP_ID}.acf"));
        if manifest.is_file() {
            let installdir = parse_app_manifest(&manifest)
                .ok()
                .and_then(|m| m.installdir)
                .unwrap_or_else(|| GTAV_LEGACY_DIR_NAME.to_string());
            let game_dir = steamapps.join("common").join(installdir);
            if game_dir.is_dir() {
                return Ok(SteamDiscovery {
                    steam_dir: Some(steam_dir),
                    game_dir,
                    manifest_path: Some(manifest),
                });
            }
        }
        let fallback_game = steamapps.join("common").join(GTAV_LEGACY_DIR_NAME);
        if fallback_game.join("GTA5.exe").is_file() {
            return Ok(SteamDiscovery {
                steam_dir: Some(steam_dir),
                game_dir: fallback_game,
                manifest_path: manifest.is_file().then_some(manifest),
            });
        }
    }

    bail!(
        "found Steam at {} but could not locate GTA V Legacy (App ID {}); pass `--game-dir` manually",
        steam_dir.display(),
        GTAV_LEGACY_APP_ID
    )
}

pub fn set_manifest_locked(manifest_path: &Path, locked: bool) -> Result<()> {
    let mut perms = fs::metadata(manifest_path)
        .with_context(|| format!("failed to stat {}", manifest_path.display()))?
        .permissions();
    perms.set_readonly(locked);
    fs::set_permissions(manifest_path, perms).with_context(|| {
        format!(
            "failed to set read_only={locked} on {}",
            manifest_path.display()
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_modern_libraryfolders_vdf() {
        let sample = r#"
"libraryfolders"
{
	"0"
	{
		"path"		"C:\\Program Files (x86)\\Steam"
		"label"		""
		"apps"
		{
			"228980"		"123"
		}
	}
	"1"
	{
		"path"		"D:\\SteamLibrary"
	}
}
"#;
        let libs = parse_library_folders(sample).expect("should parse libraryfolders.vdf");
        assert_eq!(libs.len(), 2);
        assert_eq!(libs[0], PathBuf::from(r"C:\Program Files (x86)\Steam"));
        assert_eq!(libs[1], PathBuf::from(r"D:\SteamLibrary"));
    }

    #[test]
    fn parses_appmanifest_acf() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("appmanifest_271590.acf");
        fs::write(
            &path,
            r#"
"AppState"
{
	"appid"		"271590"
	"name"		"Grand Theft Auto V Legacy"
	"StateFlags"		"4"
	"installdir"		"Grand Theft Auto V"
	"buildid"		"16700123"
	"AutoUpdateBehavior"		"1"
}
"#,
        )
        .unwrap();

        let info = parse_app_manifest(&path).unwrap();
        assert_eq!(info.app_id, 271590);
        assert_eq!(info.buildid.as_deref(), Some("16700123"));
        assert_eq!(info.state_flags, Some(4));
        assert_eq!(info.installdir.as_deref(), Some("Grand Theft Auto V"));
        assert_eq!(info.auto_update_behavior, Some(1));
    }
}
