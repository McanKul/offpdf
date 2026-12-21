//! Fonts explicitly selected for a native text edit. Never load a file named
//! by PDF content or a path from the webview.
mod catalog;
mod program;
mod writer;

use super::dto::{font_dto, TextFontDto};
use super::rewrite::TextEditIn;
use crate::error::AppError;
pub(crate) use catalog::register_user_fonts;
pub use catalog::{choices, Choice, PREFIX};
pub use program::Program;
use std::{
    collections::{BTreeMap, VecDeque},
    sync::{Arc, Mutex},
};

pub type Additions = BTreeMap<String, Arc<Program>>;
const PAGE_MAX: usize = 6;

fn unavailable() -> AppError {
    AppError::new(
        "FACE_UNAVAILABLE",
        "Font unavailable",
        "Choose a different font. This file has changed or cannot be embedded for editing.",
    )
}

pub fn load(key: &str) -> Result<Arc<Program>, AppError> {
    static RECENT: Mutex<VecDeque<(String, Arc<Program>)>> = Mutex::new(VecDeque::new());
    // A cache hit cannot authorize a deleted or replaced font.
    let bytes = catalog::bytes(key)?;
    let mut cache = RECENT.lock().map_err(|_| unavailable())?;
    if let Some((_, p)) = cache.iter().find(|(k, p)| k == key && p.bytes == bytes) {
        return Ok(p.clone());
    }
    let p = Arc::new(Program::load(key, bytes)?);
    if cache.len() == PAGE_MAX {
        cache.pop_front();
    }
    cache.push_back((key.to_string(), p.clone()));
    Ok(p)
}

pub fn metrics(key: String) -> Result<TextFontDto, AppError> {
    let p = load(&key)?;
    Ok(font_dto(key, &p.model))
}

pub fn prepare(edits: &[TextEditIn]) -> Result<Additions, AppError> {
    let mut fonts = Additions::new();
    for key in edits
        .iter()
        .flat_map(|e| &e.style.spans)
        .filter_map(|s| s.font_key.as_ref())
        .filter(|k| k.starts_with(PREFIX))
    {
        if fonts.contains_key(key) {
            continue;
        }
        if fonts.len() >= PAGE_MAX {
            return Err(AppError::new(
                "BAD_EDIT",
                "Too many fonts",
                "Use at most six new fonts per page.",
            ));
        }
        fonts.insert(key.clone(), load(key)?);
    }
    Ok(fonts)
}

#[cfg(test)]
pub use catalog::builtin_key;
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn canvas_device_font_catalog_and_mapping() {
        let key = builtin_key();
        let list = choices();
        let dto = metrics(key.clone()).unwrap();
        assert!(list.iter().any(|v| v.key == key));
        assert!("İıĞğşŞçÇÖöÜü".chars().all(|c| dto.alphabet.contains(c)));
        assert!(metrics("sys:../../untrusted.ttf".into()).is_err());
        assert!(metrics("sys:00000000000000000000000000000000".into()).is_err());
    }
}
