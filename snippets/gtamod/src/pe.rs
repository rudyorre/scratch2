use anyhow::{anyhow, Context, Result};
use pelite::PeFile;
use std::fmt;
use std::fs;
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PeVersion {
    pub major: u16,
    pub minor: u16,
    pub build: u16,
    pub revision: u16,
}

impl fmt::Display for PeVersion {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{}.{}.{}.{}",
            self.major, self.minor, self.build, self.revision
        )
    }
}

/// Reads the Win32 `VS_FIXEDFILEINFO` file version directly from a PE32 / PE32+ binary.
/// Works identically on Windows and Linux without OS-specific APIs.
pub fn read_pe_version(path: &Path) -> Result<PeVersion> {
    let bytes = fs::read(path).with_context(|| format!("failed to read {}", path.display()))?;
    read_pe_version_bytes(&bytes)
        .with_context(|| format!("failed to parse PE file version from {}", path.display()))
}

pub fn read_pe_version_bytes(bytes: &[u8]) -> Result<PeVersion> {
    let pe = PeFile::from_bytes(bytes).map_err(|e| anyhow!("invalid PE binary: {e}"))?;
    let resources = pe
        .resources()
        .map_err(|e| anyhow!("no PE resource directory: {e}"))?;
    let version_info = resources
        .version_info()
        .map_err(|e| anyhow!("no RT_VERSION resource: {e}"))?;
    let fixed = version_info
        .fixed()
        .ok_or_else(|| anyhow!("missing VS_FIXEDFILEINFO block"))?;

    Ok(PeVersion {
        major: fixed.dwFileVersion.Major,
        minor: fixed.dwFileVersion.Minor,
        build: fixed.dwFileVersion.Patch,
        revision: fixed.dwFileVersion.Build,
    })
}

/// Constructs a minimal valid PE32+ byte buffer containing a `VS_FIXEDFILEINFO` version resource.
/// Exposed hidden for integration tests without committing real Windows binaries.
#[doc(hidden)]
pub fn build_synthetic_pe(major: u16, minor: u16, build: u16, revision: u16) -> Vec<u8> {
    // Layout:
    //   0x000..0x200 : DOS header + PE32+ headers + 1 section header (.rsrc)
    //   0x200..0x400 : .rsrc section mapped at RVA 0x1000
    let mut buf = vec![0u8; 0x400];

    // DOS header
    buf[0..2].copy_from_slice(b"MZ");
    let pe_off: u32 = 0x80;
    buf[0x3c..0x40].copy_from_slice(&pe_off.to_le_bytes());

    // PE signature + COFF header
    let p = pe_off as usize;
    buf[p..p + 4].copy_from_slice(b"PE\0\0");
    buf[p + 4..p + 6].copy_from_slice(&0x8664u16.to_le_bytes()); // IMAGE_FILE_MACHINE_AMD64
    buf[p + 6..p + 8].copy_from_slice(&1u16.to_le_bytes()); // NumberOfSections = 1
    let opt_size: u16 = 0xF0;
    buf[p + 20..p + 22].copy_from_slice(&opt_size.to_le_bytes());
    buf[p + 22..p + 24].copy_from_slice(&0x0022u16.to_le_bytes()); // EXECUTABLE_IMAGE | LARGE_ADDRESS_AWARE

    // Optional header (PE32+)
    let o = p + 24;
    buf[o..o + 2].copy_from_slice(&0x020bu16.to_le_bytes()); // PE32+ magic
    buf[o + 32..o + 36].copy_from_slice(&0x1000u32.to_le_bytes()); // SectionAlignment
    buf[o + 36..o + 40].copy_from_slice(&0x200u32.to_le_bytes()); // FileAlignment
    buf[o + 56..o + 60].copy_from_slice(&0x2000u32.to_le_bytes()); // SizeOfImage
    buf[o + 60..o + 64].copy_from_slice(&0x200u32.to_le_bytes()); // SizeOfHeaders
    buf[o + 108..o + 112].copy_from_slice(&16u32.to_le_bytes()); // NumberOfRvaAndSizes

    // DataDirectory[2] = RESOURCE (offset o + 112 + 2*8 = o + 128)
    buf[o + 128..o + 132].copy_from_slice(&0x1000u32.to_le_bytes()); // RVA
    buf[o + 132..o + 136].copy_from_slice(&0x200u32.to_le_bytes()); // Size

    // Section header .rsrc (40 bytes at o + 0xF0)
    let s = o + opt_size as usize;
    buf[s..s + 5].copy_from_slice(b".rsrc");
    buf[s + 8..s + 12].copy_from_slice(&0x200u32.to_le_bytes()); // VirtualSize
    buf[s + 12..s + 16].copy_from_slice(&0x1000u32.to_le_bytes()); // VirtualAddress
    buf[s + 16..s + 20].copy_from_slice(&0x200u32.to_le_bytes()); // SizeOfRawData
    buf[s + 20..s + 24].copy_from_slice(&0x200u32.to_le_bytes()); // PointerToRawData
    buf[s + 36..s + 40].copy_from_slice(&0x4000_0040u32.to_le_bytes()); // INITIALIZED_DATA | READ

    // .rsrc directory tree (at file offset 0x200, RVA 0x1000):
    //   0x00: Root dir (16B) + 1 entry (8B) -> RT_VERSION (16) -> subdir at 0x18
    //   0x18: Name dir (16B) + 1 entry (8B) -> ID 1 -> subdir at 0x30
    //   0x30: Lang dir (16B) + 1 entry (8B) -> ID 0x0409 -> data entry at 0x48
    //   0x48: IMAGE_RESOURCE_DATA_ENTRY (16B) -> RVA 0x1060, size 0x5C
    //   0x60: VS_VERSION_INFO + VS_FIXEDFILEINFO (92 bytes = 0x5C)
    let r = 0x200;
    let write_dir = |buf: &mut [u8], off: usize, id: u32, child_off: u32| {
        buf[r + off + 14..r + off + 16].copy_from_slice(&1u16.to_le_bytes()); // NumberOfIdEntries = 1
        buf[r + off + 16..r + off + 20].copy_from_slice(&id.to_le_bytes());
        buf[r + off + 20..r + off + 24].copy_from_slice(&child_off.to_le_bytes());
    };
    write_dir(&mut buf, 0x00, 16, 0x8000_0018); // RT_VERSION -> 0x18
    write_dir(&mut buf, 0x18, 1, 0x8000_0030); // ID 1 -> 0x30
    write_dir(&mut buf, 0x30, 0x0409, 0x0000_0048); // EN-US -> data entry 0x48

    // IMAGE_RESOURCE_DATA_ENTRY at r + 0x48
    buf[r + 0x48..r + 0x4C].copy_from_slice(&0x1060u32.to_le_bytes()); // OffsetToData (RVA)
    buf[r + 0x4C..r + 0x50].copy_from_slice(&0x5Cu32.to_le_bytes()); // Size (92 bytes)

    // VS_VERSION_INFO at r + 0x60
    let v = r + 0x60;
    buf[v..v + 2].copy_from_slice(&0x5Cu16.to_le_bytes()); // wLength = 92
    buf[v + 2..v + 4].copy_from_slice(&52u16.to_le_bytes()); // wValueLength = sizeof(VS_FIXEDFILEINFO)
    buf[v + 4..v + 6].copy_from_slice(&0u16.to_le_bytes()); // wType = binary
                                                            // UTF-16LE "VS_VERSION_INFO\0" (16 u16s = 32 bytes at v+6..v+38), then 2B pad -> v+40
    let key: Vec<u16> = "VS_VERSION_INFO\0".encode_utf16().collect();
    for (i, ch) in key.iter().enumerate() {
        buf[v + 6 + i * 2..v + 8 + i * 2].copy_from_slice(&ch.to_le_bytes());
    }

    // VS_FIXEDFILEINFO at v + 40 (52 bytes)
    let f = v + 40;
    buf[f..f + 4].copy_from_slice(&0xFEEF_04BDu32.to_le_bytes()); // dwSignature
    buf[f + 4..f + 8].copy_from_slice(&0x0001_0000u32.to_le_bytes()); // dwStrucVersion
    let ms = ((major as u32) << 16) | (minor as u32);
    let ls = ((build as u32) << 16) | (revision as u32);
    buf[f + 8..f + 12].copy_from_slice(&ms.to_le_bytes()); // dwFileVersionMS
    buf[f + 12..f + 16].copy_from_slice(&ls.to_le_bytes()); // dwFileVersionLS
    buf[f + 16..f + 20].copy_from_slice(&ms.to_le_bytes()); // dwProductVersionMS
    buf[f + 20..f + 24].copy_from_slice(&ls.to_le_bytes()); // dwProductVersionLS

    buf
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_synthetic_pe_version_all_four_fields() {
        let pe = build_synthetic_pe(1, 2, 3411, 56);
        let ver = read_pe_version_bytes(&pe).expect("should parse synthetic PE");
        assert_eq!(ver.to_string(), "1.2.3411.56");
    }

    #[test]
    fn rejects_non_pe_bytes() {
        assert!(read_pe_version_bytes(b"not a pe file").is_err());
    }
}
