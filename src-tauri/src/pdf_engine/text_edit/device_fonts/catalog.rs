//! Only local, static TrueType outlines that allow editing and embedding.
//! Renderer input is a digest, never a path. Recheck the exact bytes on use.
use super::{unavailable, AppError};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::OnceLock,
};
use ttf_parser::{name_id, Face, Permissions};

const BUILTIN: &[u8] = include_bytes!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/resources/fonts/NotoSans-Regular.ttf"
));
const MAX_BYTES: u64 = 3 << 20;
pub const PREFIX: &str = "sys:";
static FILES: OnceLock<BTreeMap<String, Entry>> = OnceLock::new();

#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Choice {
    pub key: String,
    pub display_name: String,
    pub bytes: usize,
}

struct Entry {
    choice: Choice,
    path: Option<PathBuf>,
}

fn id(data: &[u8]) -> String {
    let sha = format!("{:x}", Sha256::digest(data));
    format!("{PREFIX}{sha:.32}")
}

pub(super) fn parse(data: &[u8]) -> Option<Face<'_>> {
    let face = Face::parse(data, 0).ok()?;
    (face.tables().glyf.is_some()
        && !face.is_variable()
        && matches!(
            face.permissions(),
            Some(Permissions::Installable | Permissions::Editable)
        )
        && face.is_outline_embedding_allowed()
        && face.glyph_index(' ').is_some()
        && ttf_parser::fonts_in_collection(data).is_none())
    .then_some(face)
}

fn read(path: &Path) -> Option<Vec<u8>> {
    let m = fs::symlink_metadata(path).ok()?;
    if !m.is_file() || !(1..=MAX_BYTES).contains(&m.len()) {
        return None;
    }
    let mut bytes = Vec::with_capacity(m.len() as usize);
    fs::File::open(path)
        .ok()?
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() as u64 == m.len()).then_some(bytes)
}

// Set once by the native host. A renderer or PDF cannot add a search path.
static USER_FONTS: OnceLock<PathBuf> = OnceLock::new();

pub(crate) fn register_user_fonts(dir: PathBuf) {
    if dir.is_absolute() {
        let _ = USER_FONTS.set(dir);
    }
}

fn folders() -> Vec<PathBuf> {
    let mut dirs: Vec<_> = USER_FONTS.get().cloned().into_iter().collect();
    #[cfg(target_os = "macos")]
    dirs.extend([
        PathBuf::from("/System/Library/Fonts/Supplemental"),
        PathBuf::from("/Library/Fonts"),
        PathBuf::from("/System/Library/Fonts"),
    ]);
    #[cfg(windows)]
    dirs.push(PathBuf::from(r"C:\Windows\Fonts"));
    #[cfg(not(any(windows, target_os = "macos")))]
    dirs.extend([
        PathBuf::from("/usr/share/fonts/truetype"),
        PathBuf::from("/usr/local/share/fonts"),
    ]);
    dirs
}

fn catalog() -> &'static BTreeMap<String, Entry> {
    FILES.get_or_init(|| {
        let mut files = BTreeMap::new();
        let mut insert = |data: &[u8], path: Option<PathBuf>| {
            let Some(face) = parse(data) else { return };
            let Some(display_name) = face
                .names()
                .into_iter()
                .filter(|n| n.name_id == name_id::FULL_NAME)
                .filter_map(|n| Some((n.language_id != 0x0409, n.to_string()?)))
                .min_by_key(|(fallback, _)| *fallback)
                .map(|(_, name)| name)
                .filter(|s| {
                    !s.trim().is_empty() && s.len() <= 120 && !s.contains(char::is_control)
                })
            else {
                return;
            };
            let key = id(data);
            files.entry(key.clone()).or_insert(Entry {
                choice: Choice {
                    key,
                    display_name,
                    bytes: data.len(),
                },
                path,
            });
        };
        insert(BUILTIN, None);
        let mut dirs = folders();
        #[cfg(not(any(windows, target_os = "macos")))]
        for root in dirs.clone() {
            dirs.extend(
                fs::read_dir(root)
                    .into_iter()
                    .flatten()
                    .flatten()
                    .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
                    .take(48)
                    .map(|e| e.path()),
            );
        }
        let mut left = 192usize << 20;
        for path in dirs
            .drain(..)
            .filter(|d| d.is_absolute())
            .flat_map(|d| fs::read_dir(d).into_iter().flatten().flatten())
            .map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|e| e.eq_ignore_ascii_case("ttf")))
            .take(512)
        {
            if left == 0 {
                break;
            }
            if let Some(data) = read(&path) {
                left = left.saturating_sub(data.len());
                insert(&data, Some(path));
            }
        }
        files
    })
}

pub fn choices() -> Vec<Choice> {
    let mut entries: Vec<_> = catalog().values().map(|e| e.choice.clone()).collect();
    entries.sort_by(|a, b| a.display_name.cmp(&b.display_name));
    entries
}

pub(super) fn bytes(key: &str) -> Result<Vec<u8>, AppError> {
    let entry = catalog().get(key).ok_or_else(unavailable)?;
    let data = match &entry.path {
        Some(p) => read(p).ok_or_else(unavailable)?,
        None => BUILTIN.to_vec(),
    };
    if id(&data) != key {
        return Err(unavailable());
    }
    Ok(data)
}

#[cfg(test)]
pub fn builtin_key() -> String {
    id(BUILTIN)
}

#[test]
fn canvas_device_font_rejects_restricted_and_preview_only_programs() {
    use ttf_parser::Tag;
    let face = Face::parse(BUILTIN, 0).unwrap();
    let os2 = face.raw_face().table(Tag::from_bytes(b"OS/2")).unwrap();
    let flags = os2.as_ptr() as usize - BUILTIN.as_ptr() as usize + 8;
    for policy in [2u16, 4, 0x200] {
        let mut data = BUILTIN.to_vec();
        data[flags..flags + 2].copy_from_slice(&policy.to_be_bytes());
        assert!(
            parse(&data).is_none(),
            "fsType {policy} must not be embedded"
        );
    }
    assert!(parse(b"not a font").is_none());
}
