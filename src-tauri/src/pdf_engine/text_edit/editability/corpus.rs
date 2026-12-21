//! The documents the editability report measures: the committed fixture corpora, the in-memory
//! producer stand-ins of the compatibility matrix (EDIT_TEXT.md §11) and a few files derived from
//! a committed fixture at run time. Everything is synthetic, MIT-licensed and deterministic; no
//! personal or third-party PDF is read.

#[cfg(test)]
// the module is test-only (declared under #[cfg(all(test, unix))]); this line ends the API scan
use crate::pdf_engine::text_edit::testkit::producers::{self, helvetica_page};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Command;

/// One measured document. `id` is stable and path-free; it keys the baseline.
pub(crate) struct CorpusDoc {
    pub id: String,
    /// Where the bytes come from, relative to the repository (never an absolute path).
    pub origin: String,
    pub traits: Vec<String>,
    pub make: Make,
}

pub(crate) enum Make {
    /// A committed PDF under `fixtures/`.
    Committed(PathBuf),
    /// Bytes generated in memory by the test kit.
    Generated(fn() -> Vec<u8>),
    /// `text-tj.pdf` encrypted by qpdf (empty user password).
    Encrypted,
    /// `text-tj.pdf` cut short: no xref table or trailer.
    Truncated,
}

/// The corpus groups, in report order. Each group is checked against the baseline by its own
/// test so the groups run in parallel.
pub(crate) const GROUPS: [&str; 4] = ["source-edit", "paragraph-layout", "producer", "derived"];

pub(crate) fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("repository root")
        .to_path_buf()
}

pub(crate) fn fixtures_dir() -> PathBuf {
    repo_root().join("fixtures")
}

/// All documents of `group` (one of `GROUPS`).
pub(crate) fn group(group: &str) -> Vec<CorpusDoc> {
    match group {
        "source-edit" => source_edit(),
        "paragraph-layout" => paragraph_layout(),
        "producer" => producer_stand_ins(),
        "derived" => derived(),
        other => panic!("unknown corpus group {other}"),
    }
}

pub(crate) fn all() -> Vec<CorpusDoc> {
    GROUPS.iter().flat_map(|g| group(g)).collect()
}

fn manifest(dir: &str) -> Value {
    let path = fixtures_dir().join(dir).join("manifest.json");
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("read fixtures/{dir}/manifest.json: {e}"));
    serde_json::from_str(&text)
        .unwrap_or_else(|e| panic!("parse fixtures/{dir}/manifest.json: {e}"))
}

fn str_field<'a>(v: &'a Value, key: &str, dir: &str) -> &'a str {
    v.get(key)
        .and_then(Value::as_str)
        .unwrap_or_else(|| panic!("fixtures/{dir}/manifest.json: entry without string {key:?}"))
}

fn entries<'a>(m: &'a Value, dir: &str) -> &'a [Value] {
    m["fixtures"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_else(|| panic!("fixtures/{dir}/manifest.json: no fixtures array"))
}

/// The #32 corpus. Traits are the manifest's `structures` plus its `intent`.
fn source_edit() -> Vec<CorpusDoc> {
    let dir = "source-edit";
    let m = manifest(dir);
    entries(&m, dir)
        .iter()
        .map(|f| {
            let id = str_field(f, "id", dir);
            let file = str_field(f, "path", dir);
            let mut traits: Vec<String> = f["structures"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            traits.push(format!("intent:{}", str_field(f, "intent", dir)));
            CorpusDoc {
                id: format!("{dir}/{id}"),
                origin: format!("fixtures/{dir}/{file}"),
                traits,
                make: Make::Committed(fixtures_dir().join(dir).join(file)),
            }
        })
        .collect()
}

/// The #167 paragraph ground truth: columns, lists, mixed fonts, a rotated page.
fn paragraph_layout() -> Vec<CorpusDoc> {
    let dir = "paragraph-layout";
    let m = manifest(dir);
    entries(&m, dir)
        .iter()
        .map(|f| {
            let file = str_field(f, "file", dir);
            let stem = file.trim_end_matches(".pdf");
            let mut traits = vec![
                "paragraphs".to_string(),
                format!("rotate-{}", f["rotation"].as_i64().unwrap_or(0)),
            ];
            if f["ambiguous"].as_bool() == Some(true) {
                traits.push("ambiguous-order".into());
            }
            CorpusDoc {
                id: format!("{dir}/{stem}"),
                origin: format!("fixtures/{dir}/{file}"),
                traits,
                make: Make::Committed(fixtures_dir().join(dir).join(file)),
            }
        })
        .collect()
}

fn generated(id: &str, func: &str, traits: &[&str], make: fn() -> Vec<u8>) -> CorpusDoc {
    CorpusDoc {
        id: format!("producer/{id}"),
        origin: format!("generated: text_edit::testkit::producers::{func}"),
        traits: traits.iter().map(|t| t.to_string()).collect(),
        make: Make::Generated(make),
    }
}

fn per_glyph_joined() -> Vec<u8> {
    producers::per_glyph(None)
}

/// An invoice-like table: every cell its own show operator on a shared baseline.
fn table() -> Vec<u8> {
    let rows = [
        ["Item", "Qty", "Price"],
        ["Map", "2", "9.50"],
        ["Lamp", "1", "24.00"],
    ];
    let mut content = String::new();
    for (r, row) in rows.iter().enumerate() {
        let y = 700 - 18 * r;
        for (c, cell) in row.iter().enumerate() {
            let x = 72 + 120 * c;
            content.push_str(&format!("BT /F1 11 Tf {x} {y} Td ({cell}) Tj ET\n"));
        }
    }
    helvetica_page(content.as_bytes())
}

/// The producer rows of the compatibility matrix (EDIT_TEXT.md §11), built in memory.
fn producer_stand_ins() -> Vec<CorpusDoc> {
    vec![
        generated(
            "word",
            "word",
            &["Microsoft Word", "TrueType subset", "tagged"],
            producers::word,
        ),
        generated(
            "word-tr",
            "word_tr",
            &["Microsoft Word", "Turkish", "mixed fonts"],
            producers::word_tr,
        ),
        generated(
            "libre",
            "libre",
            &["LibreOffice", "symbolic TrueType"],
            producers::libre,
        ),
        generated(
            "libre-cff",
            "libre_cff",
            &["LibreOffice", "CFF"],
            producers::libre_cff,
        ),
        generated(
            "skia",
            "skia",
            &["Chrome / Google Docs", "Type0", "flipped matrix"],
            producers::skia,
        ),
        generated(
            "quartz",
            "quartz",
            &["macOS Quartz", "symbolic TrueType"],
            producers::quartz,
        ),
        generated(
            "per-glyph",
            "per_glyph(None)",
            &["one glyph per operator"],
            per_glyph_joined,
        ),
        generated(
            "pdftex",
            "pdftex",
            &["pdfTeX", "Type1", "no ToUnicode"],
            producers::pdftex,
        ),
        generated(
            "xetex",
            "xetex",
            &["XeLaTeX", "CIDFontType0C"],
            producers::xetex,
        ),
        generated(
            "indd",
            "indd",
            &["InDesign", "layers", "text in Form"],
            producers::indd,
        ),
        generated(
            "std14",
            "std14",
            &["report generator", "standard 14 fonts"],
            producers::std14,
        ),
        generated(
            "nonemb",
            "nonemb",
            &["font not embedded"],
            producers::nonemb,
        ),
        generated(
            "ocr",
            "ocr",
            &["scan", "invisible OCR text"],
            producers::ocr,
        ),
        generated(
            "shared",
            "shared",
            &["shared content streams"],
            producers::shared,
        ),
        CorpusDoc {
            id: "producer/table".into(),
            origin: "generated: text_edit::editability::corpus::table".into(),
            traits: vec!["table".into(), "one operator per cell".into()],
            make: Make::Generated(table),
        },
    ]
}

fn derived() -> Vec<CorpusDoc> {
    let origin = "fixtures/source-edit/text-tj.pdf";
    vec![
        CorpusDoc {
            id: "derived/encrypted".into(),
            origin: format!("{origin}, encrypted by qpdf (AES-256, empty user password)"),
            traits: vec!["encrypted".into()],
            make: Make::Encrypted,
        },
        CorpusDoc {
            id: "derived/truncated".into(),
            origin: format!("{origin}, first 60 % of its bytes"),
            traits: vec!["damaged".into(), "no xref or trailer".into()],
            make: Make::Truncated,
        },
    ]
}

fn text_tj() -> PathBuf {
    fixtures_dir().join("source-edit/text-tj.pdf")
}

/// Writes the document's bytes into `dir` and returns the path. Committed fixtures are copied
/// so nothing (not even a cache file) can ever be written next to the committed original.
pub(crate) fn materialize(doc: &CorpusDoc, dir: &Path, qpdf: &Path) -> PathBuf {
    let dest = dir.join(format!("{}.pdf", doc.id.replace('/', "--")));
    match &doc.make {
        Make::Committed(path) => {
            std::fs::copy(path, &dest).unwrap_or_else(|e| panic!("copy {}: {e}", doc.origin));
        }
        Make::Generated(make) => {
            std::fs::write(&dest, make()).expect("write generated fixture");
        }
        Make::Encrypted => {
            let out = Command::new(qpdf)
                .args(["--encrypt", "", "editability-owner", "256", "--"])
                .arg(text_tj())
                .arg(&dest)
                .output()
                .expect("run qpdf --encrypt");
            assert!(
                out.status.success(),
                "qpdf --encrypt failed: {}",
                String::from_utf8_lossy(&out.stderr)
            );
        }
        Make::Truncated => {
            let bytes = std::fs::read(text_tj()).expect("read text-tj.pdf");
            std::fs::write(&dest, &bytes[..bytes.len() * 6 / 10]).expect("write truncated");
        }
    }
    dest
}
