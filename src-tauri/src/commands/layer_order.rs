//! One-page proof of mixed native and added layers. Use Save's real writer
//! and verification gates, with neither a public destination nor job events.

use crate::error::AppError;
use crate::models::{JobHandle, PageGroup};
use crate::pdf_engine::edit_overlay::{self, EditDocumentIn, EditObjectIn};
use crate::pdf_engine::render::base64;
use crate::pdf_engine::text_edit::{
    engines::{run_tool, Engines, RunOpts},
    limits::PREVIEW_PDF_MAX_BYTES,
    reasons,
    snapshot::read_snapshot,
};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};

/// One visible editor. Only the newest waiting request retains its document,
/// and at most one worker holds a source snapshot or launches export tools.
#[derive(Default)]
pub struct LayerPreviews {
    worker: tauri::async_runtime::Mutex<()>,
    latest: Mutex<(Weak<JobHandle>, Option<EditDocumentIn>)>,
}

impl LayerPreviews {
    fn submit(&self, document: EditDocumentIn) -> Arc<JobHandle> {
        let job = Arc::new(JobHandle {
            child: Mutex::new(None),
            cancelled: false.into(),
        });
        let mut latest = self.latest.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(previous) = latest.0.upgrade() {
            previous.cancel();
        }
        *latest = (Arc::downgrade(&job), Some(document));
        job
    }

    fn take(&self, job: &Arc<JobHandle>) -> Result<EditDocumentIn, AppError> {
        let mut latest = self.latest.lock().unwrap_or_else(|e| e.into_inner());
        if !latest.0.ptr_eq(&Arc::downgrade(job)) {
            return Err(AppError::cancelled());
        }
        latest.1.take().ok_or_else(AppError::cancelled)
    }
}

#[tauri::command]
pub async fn preview_layer_order(
    app: tauri::AppHandle,
    previews: tauri::State<'_, LayerPreviews>,
    path: String,
    page_index: u32,
    fingerprint: String,
    document: EditDocumentIn,
) -> Result<String, AppError> {
    let job = previews.submit(document);
    let _worker = previews.worker.lock().await;
    let document = previews.take(&job)?;
    tauri::async_runtime::spawn_blocking(move || {
        render(
            &Engines::resolve(&app)?,
            Some(&app),
            &edit_overlay::find_font_path(&app)?,
            &crate::utils::temp::root(&app)?,
            &job,
            Path::new(&path),
            page_index,
            &fingerprint,
            &document,
        )
    })
    .await
    .map_err(|e| AppError::engine_failed(format!("Layer preview worker: {e}")))?
}

fn invalid() -> AppError {
    AppError::new(
        "BAD_EDIT",
        "Cannot preview these layers",
        "Check the page and the local images, then try again.",
    )
}

fn local_file(path: &Path) -> Result<(), AppError> {
    // Reject URLs, remote shares and special files before opening any input.
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        if !matches!(path.components().next(), Some(Component::Prefix(p))
            if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
        {
            return Err(invalid());
        }
    }
    if !path.is_absolute() || path.to_string_lossy().starts_with("//") || !path.is_file() {
        return Err(invalid());
    }
    Ok(())
}

fn validate(doc: &EditDocumentIn, page: u32, fp: &str) -> Result<(), AppError> {
    use EditObjectIn::*;
    // Save permits 500 added paints and 500 source edits, plus one order here.
    if doc.version != 1 || doc.objects.len() > 1_001 {
        return Err(invalid());
    }
    let mut slots = None;
    let mut overlays = 0;
    for obj in &doc.objects {
        if obj.page_index() != 0 {
            return Err(invalid());
        }
        if let LayerOrder { slots: order, .. } = obj {
            if slots.replace(order.len()).is_some() {
                return Err(invalid());
            }
        }
        match obj {
            SourceText {
                source_page_index,
                source_fingerprint,
                ..
            }
            | SourcePaint {
                source_page_index,
                source_fingerprint,
                ..
            }
            | SourceImage {
                source_page_index,
                source_fingerprint,
                ..
            }
            | LayerOrder {
                source_page_index,
                source_fingerprint,
                ..
            } => {
                if *source_page_index != page || source_fingerprint != fp {
                    return Err(invalid());
                }
            }
            o if o.triggers_overlay() => overlays += 1,
            _ => return Err(invalid()), // annotations, links and redactions are not canvas paints
        }
        if let Image { path, sha256, .. } = obj {
            if !sha256
                .as_ref()
                .is_some_and(|s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()))
            {
                return Err(invalid());
            }
            local_file(Path::new(path))?;
        }
        if let SourceImage {
            effects: Some(fx), ..
        }
        | Image {
            effects: Some(fx), ..
        } = obj
        {
            if let Some(replacement) = &fx.replacement {
                local_file(Path::new(&replacement.path))?;
            }
        }
    }
    if overlays == 0 || slots != Some(overlays) {
        return Err(invalid());
    }
    Ok(())
}

/// Under textedit so the app's existing startup cleanup also covers crashes.
struct Workspace(PathBuf);

impl Workspace {
    fn create(root: &Path) -> Result<Self, AppError> {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let parent = root.join("textedit");
        let io = |e| AppError::io("Could not create the layer preview folder.", e);
        std::fs::create_dir_all(&parent).map_err(io)?;
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let dir = parent.join(format!("layers-{}-{n}", std::process::id()));
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&dir).map_err(io)?;
        Ok(Self(dir))
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn render(
    engines: &Engines,
    app: Option<&tauri::AppHandle>,
    font: &Path,
    root: &Path,
    job: &Arc<JobHandle>,
    path: &Path,
    page_index: u32,
    fingerprint: &str,
    document: &EditDocumentIn,
) -> Result<String, AppError> {
    if job.is_cancelled() {
        return Err(AppError::cancelled());
    }
    validate(document, page_index, fingerprint)?;
    local_file(path)?;
    let snap = read_snapshot(path)?;
    if snap.fingerprint.to_string() != fingerprint {
        return Err(reasons::stale(
            &crate::pdf_engine::text_edit::cache::file_name(path),
        ));
    }
    let page = page_index
        .checked_add(1)
        .filter(|&p| p as usize <= snap.pages.len())
        .ok_or_else(invalid)?;
    let work = Workspace::create(root)?;
    let source = work.0.join("source.pdf");
    let output = work.0.join("preview.pdf");
    // Never let qpdf reread a path the user may have replaced after validation.
    std::fs::write(&source, snap.bytes.as_slice())
        .map_err(|e| AppError::io("Could not stage the layer preview.", e))?;
    drop(snap);
    let group = PageGroup {
        path: source.to_str().ok_or_else(invalid)?.to_owned(),
        pages: page.to_string(),
    };
    let opts = RunOpts {
        cancel: Some(&job.cancelled),
        handle: Some(job),
        ..Default::default()
    };
    edit_overlay::export_edit_pdf_with_check_exe(
        &[group],
        output.to_str().ok_or_else(invalid)?,
        document,
        font,
        &work.0,
        "",
        opts.cancel,
        &engines.qpdf,
        opts.handle,
        app,
        &[],
        &[],
        false,
        false,
        |args| {
            let argv: Vec<_> = args.iter().map(Into::into).collect();
            let out = run_tool(&engines.qpdf, &argv, false, &opts)?;
            match out.code {
                0 | 3 => Ok(()),
                _ => Err(AppError::engine_failed(
                    "Could not assemble the layer preview.",
                )),
            }
        },
    )?;
    let mut bytes = Vec::new();
    std::fs::File::open(output)
        .and_then(|f| f.take(PREVIEW_PDF_MAX_BYTES + 1).read_to_end(&mut bytes))
        .map_err(|e| AppError::io("Could not read the layer preview.", e))?;
    if bytes.len() as u64 > PREVIEW_PDF_MAX_BYTES {
        return Err(AppError::new(
            "PREVIEW_UNAVAILABLE",
            "Page too large",
            "This page is too large to preview.",
        ));
    }
    if job.is_cancelled() {
        return Err(AppError::cancelled());
    }
    let pdf = base64(&bytes);
    if job.is_cancelled() {
        return Err(AppError::cancelled());
    }
    Ok(pdf)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample(page: u32) -> EditDocumentIn {
        serde_json::from_value(json!({"version":1, "objects":[
            {"kind":"rect", "pageIndex":page, "rect":{"x":0,"y":0,"w":9,"h":9}},
            {"kind":"layerOrder","pageIndex":0,"sourcePageIndex":3,"sourceFingerprint":"fp","slots":[1]}
        ]})).unwrap()
    }

    #[test]
    fn layer_order_only_the_latest_job_can_claim_a_document() {
        let previews = LayerPreviews::default();
        let running = previews.submit(sample(1));
        previews.take(&running).unwrap();
        let queued = previews.submit(sample(2));
        let newest = previews.submit(sample(3));
        assert!(running.is_cancelled() && queued.is_cancelled());
        assert_eq!(previews.take(&queued).unwrap_err().code, "CANCELLED");
        assert!(!newest.is_cancelled());
        assert_eq!(previews.take(&newest).unwrap().objects[0].page_index(), 3);
        assert!(previews.take(&newest).is_err());
    }

    #[test]
    fn layer_order_rejects_unscoped_pages_missing_slots_and_external_files() {
        let mut doc = sample(0);
        assert!(validate(&doc, 3, "fp").is_ok());
        assert!(validate(&sample(1), 3, "fp").is_err());
        assert!(validate(&doc, 0, "fp").is_err());
        assert!(validate(&doc, 3, "other").is_err());
        doc.objects.push(doc.objects[1].clone());
        assert!(validate(&doc, 3, "fp").is_err());
        doc.objects.pop();
        doc.objects.push(doc.objects[0].clone());
        assert!(validate(&doc, 3, "fp").is_err());
        doc.objects.pop();
        for path in [
            "https://example.invalid/pic.png",
            "file:///tmp/a",
            "//host/image",
            "a.png",
        ] {
            doc.objects[0] = serde_json::from_value(json!({
                "kind":"image", "pageIndex":0, "rect":{"x":0,"y":0,"w":8,"h":8},
                "path":path, "sha256":"a".repeat(64)
            }))
            .unwrap();
            assert!(validate(&doc, 3, "fp").is_err());
        }
        doc.objects.pop();
        assert!(validate(&doc, 3, "fp").is_err());
    }
}
