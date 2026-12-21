//! OffPDF Tauri backend.
//!
//! Local-first, offline-only. The backend NEVER makes a network request.
//! All PDF processing happens by spawning a local/bundled `qpdf` binary and
//! streaming its output. Only file *paths* cross the IPC boundary — never file
//! bytes — so multi-gigabyte PDFs are handled without buffering them in memory.
//!
//! ## Command contract (implemented in `commands::*`)
//!
//! Files / system (`commands::files`):
//!   - `pick_pdf_files() -> Result<Vec<String>, AppError>`
//!   - `pick_pdf_file() -> Result<Option<String>, AppError>`
//!   - `pick_output_folder() -> Result<Option<String>, AppError>`
//!   - `get_file_info(path: String) -> Result<FileInfo, AppError>`
//!   - `check_disk_space(path: String, required_bytes: u64) -> Result<DiskSpaceInfo, AppError>`
//!   - `open_path(path: String) -> Result<(), AppError>`
//!   - `clear_temp_files() -> Result<u64, AppError>`  (bytes freed)
//!   - `get_temp_dir() -> Result<String, AppError>`
//!   - `take_opened_paths() -> Vec<String>`  (OS Open With / argv; paths only)
//!
//! PDF operations (`commands::pdf`) — all take a frontend-generated `job_id`
//! and emit `job:update` events while running:
//!   - `merge_pdfs(window, registry, job_id, input_paths: Vec<String>, output_path: String)`
//!   - `split_pdf(window, registry, job_id, input_path: String, output_dir: String, mode: SplitMode)`
//!   - `extract_pages(window, registry, job_id, input_path, output_path, pages: String)`
//!   - `delete_pages(window, registry, job_id, input_path, output_path, pages: String)`
//!   - `rotate_pages(window, registry, job_id, input_path, output_path, pages: String, angle: i32)`
//!   - `reorder_pages(window, registry, job_id, input_path, output_path, order: String)`
//!   - `optimize_pdf(window, registry, job_id, input_path, output_path)`
//!   - all return `Result<JobResult, AppError>`
//!
//! Jobs (`commands::jobs`):
//!   - `cancel_job(registry, job_id: String) -> Result<(), AppError>`
//!
//! Edit text (`commands::text_edit`, state `text_edit::cache::TextEditCache`):
//!   - `open_text_source(input_path) -> TextSourceDto`
//!   - `inspect_text_page(input_path, fingerprint, page_index) -> PageTextDto`
//!   - `copy_pdf_picture(input_path, fingerprint, page_index, locator) -> String`
//!   - `preview_text_edits(input_path, fingerprint, page_index, edits) -> TextPreviewDto`
//!   - `preview_layer_order(path, page_index, fingerprint, document) -> String` (one page, base64)
//!   - `release_text_source(input_path) -> ()`
//!
//! Local model setup (`commands::ai`) — paths in, never file bytes:
//!   - `ai_pick_model_file() -> Result<Option<String>, AppError>`
//!   - `ai_preview_model(path) -> Result<ModelPreview, AppError>`
//!   - `ai_import_model(path, expected_sha256) -> Result<ModelManifest, AppError>`
//!   - `ai_list_models() -> Result<ModelSetupSnapshot, AppError>`
//!   - `ai_check_compatibility(requirements) -> Result<CompatibilityReport, AppError>`
//!   - `ai_load_model(checksum) -> Result<(), AppError>`
//!   - `ai_unload_model() -> Result<(), AppError>`
//!   - `ai_cancel() -> Result<(), AppError>`
//!   - `ai_generate(prompt) -> Result<String, AppError>`
//!   - `ai_remove_model(checksum) -> Result<ModelRemoveResult, AppError>`

mod ai;
mod commands;
mod error;
mod models;
mod os_open;
mod pdf_engine;
mod utils;

#[cfg(test)]
mod ocr_langs_tests;

#[cfg(test)]
mod ai_compatibility_tests;

#[cfg(test)]
mod ai_lifecycle_tests;

#[cfg(test)]
mod ai_store_tests;

#[cfg(test)]
mod ai_tests;

use std::sync::Arc;

use commands::ai::AiSession;
use models::JobRegistry;
use std::sync::Mutex;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default();

    // First plugin: a second launch forwards argv to this process instead of
    // opening another empty workspace. Local IPC only (named pipe / UDS / D-Bus).
    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            os_open::focus_main_window(app);
            os_open::enqueue_opened_paths(app, os_open::parse_opened_argv(args));
        }));
    }

    builder
        // Local file dialogs (open/save). No network.
        .plugin(tauri_plugin_dialog::init())
        // Open a file or folder in the OS default handler. No network.
        .plugin(tauri_plugin_opener::init())
        // Shared, cancellable job registry.
        .manage(JobRegistry::default())
        .manage(Mutex::new(os_open::OpenedPathQueue::default()))
        // Snapshots of the files open in Edit text (paths in, JSON out).
        .manage(crate::pdf_engine::text_edit::cache::TextEditCache::default())
        // In-process Fake + selected checksum. Store on disk is the source of truth.
        .manage(Arc::new(AiSession::new()))
        .manage(commands::layer_order::LayerPreviews::default())
        .invoke_handler(tauri::generate_handler![
            // files / system
            commands::files::pick_pdf_files,
            commands::files::pick_pdf_file,
            commands::files::pick_output_folder,
            commands::files::pick_image_file,
            commands::files::preview_image,
            commands::files::get_file_info,
            commands::files::check_disk_space,
            commands::files::open_path,
            commands::files::copy_file,
            commands::files::clear_temp_files,
            commands::files::get_temp_dir,
            os_open::take_opened_paths,
            // pdf operations
            commands::pdf::merge_pdfs,
            commands::pdf::assemble_pdf,
            commands::pdf::edit_pdf,
            commands::pdf::split_pdf,
            commands::pdf::extract_pages,
            commands::pdf::delete_pages,
            commands::pdf::rotate_pages,
            commands::pdf::reorder_pages,
            commands::pdf::optimize_pdf,
            commands::pdf::compress_pdf,
            commands::pdf::protect_pdf,
            commands::pdf::unlock_pdf,
            commands::pdf::add_page_numbers,
            commands::pdf::stamp_pdf,
            commands::pdf::edit_pdf_overlays,
            commands::pdf::watermark_pdf,
            commands::pdf::crop_pdf,
            commands::pdf::poster_pdf,
            commands::pdf::nup_pdf,
            // jobs
            commands::jobs::cancel_job,
            // local model setup (paths in, never file bytes)
            commands::ai::ai_pick_model_file,
            commands::ai::ai_preview_model,
            commands::ai::ai_import_model,
            commands::ai::ai_list_models,
            commands::ai::ai_check_compatibility,
            commands::ai::ai_load_model,
            commands::ai::ai_unload_model,
            commands::ai::ai_cancel,
            commands::ai::ai_generate,
            commands::ai::ai_remove_model,
            // page preview / review
            commands::render::renderer_available,
            commands::render::render_thumbnails,
            commands::render::image_to_pdf,
            commands::render::pdf_to_images,
            commands::render::pdf_text,
            commands::render::page_pdf,
            commands::render::pdf_outline,
            commands::render::list_pdf_links,
            commands::render::list_pdf_form_fields,
            commands::render::list_pdf_annots,
            commands::render::diff_pages,
            commands::render::office_available,
            commands::render::office_to_pdf,
            commands::render::office_to_pdf_batch,
            commands::render::pdf_to_office,
            commands::render::ocr_available,
            commands::render::ocr_list_langs,
            commands::render::ocr_pdf,
            commands::render::pdfa_pdf,
            commands::render::detect_blank_pages,
            commands::render::read_pdf_meta,
            commands::render::write_pdf_meta,
            commands::render::export_pdf_text,
            // edit text (in-place changes of existing text; Save is edit_pdf_overlays)
            commands::text_edit::list_device_fonts,
            commands::text_edit::device_font_metrics,
            commands::text_edit::open_text_source,
            commands::text_edit::inspect_text_page,
            commands::text_edit::copy_pdf_picture,
            pdf_engine::edit_overlay::measure_copied_text,
            commands::text_edit::preview_text_edits,
            commands::layer_order::preview_layer_order,
            commands::text_edit::release_text_source,
        ])
        .setup(|app| {
            #[cfg(desktop)]
            {
                use tauri::Manager;
                #[cfg(windows)]
                let fonts = app.path().local_data_dir().map(|p| p.join("Microsoft/Windows/Fonts"));
                #[cfg(not(windows))]
                let fonts = app.path().font_dir();
                if let Ok(dir) = fonts {
                    pdf_engine::text_edit::device_fonts::register_user_fonts(dir);
                }
            }
            os_open::enqueue_cold_start_argv(app.handle());
            // No Edit text source is open yet: copies left by a crash are deleted.
            if let Ok(root) = utils::temp::root(app.handle()) {
                pdf_engine::text_edit::cache::clear_stale_folders(&root);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while running the OffPDF application")
        .run(|app, event| {
            // Finder delivers Opened only on macOS. Linux/Windows use argv +
            // single-instance (enqueue_cold_start_argv / plugin callback).
            match event {
                #[cfg(target_os = "macos")]
                tauri::RunEvent::Opened { urls } => {
                    let paths = urls
                        .iter()
                        .filter_map(|url| os_open::parse_opened_token(url.as_str()))
                        .collect();
                    os_open::enqueue_opened_paths(app, paths);
                }
                // Nothing stays open after exit: drop Edit text copies, including
                // pictures copied out of a PDF, instead of waiting for the next launch.
                tauri::RunEvent::Exit => {
                    if let Ok(root) = utils::temp::root(app) {
                        pdf_engine::text_edit::cache::clear_stale_folders(&root);
                    }
                }
                _ => {}
            }
        });
}

#[cfg(test)]
mod os_open_tests;
