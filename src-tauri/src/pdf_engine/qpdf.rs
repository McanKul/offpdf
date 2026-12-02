//! qpdf binary resolution and small qpdf-backed queries.

use crate::error::AppError;
#[cfg(target_os = "linux")]
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use tauri::Manager;

/// Platform binary name for qpdf.
fn exe_name() -> &'static str {
    if cfg!(windows) {
        "qpdf.exe"
    } else {
        "qpdf"
    }
}

/// Resolve a packaged engine without a Tauri handle. AppImage resources live
/// under usr/lib/<app-name>/, not beside the executable in usr/bin/.
pub(crate) fn bundled_tool_standalone(exe: &str) -> Option<PathBuf> {
    let current = std::env::current_exe().ok()?;
    bundled_tool_for_executable(&current, exe)
}

fn bundled_tool_for_executable(current: &Path, exe: &str) -> Option<PathBuf> {
    let parent = current.parent()?;
    let beside_exe = parent.join("binaries").join(exe);
    if beside_exe.is_file() {
        return Some(beside_exe);
    }

    #[cfg(target_os = "linux")]
    if let Some(usr_dir) = parent.parent() {
        for app_name in [
            current.file_stem()?,
            OsStr::new("OffPDF"),
            OsStr::new("offpdf"),
        ] {
            let candidate = usr_dir
                .join("lib")
                .join(app_name)
                .join("binaries")
                .join(exe);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    None
}

#[cfg(all(test, target_os = "linux"))]
mod appimage_tests {
    use super::bundled_tool_for_executable;

    #[test]
    fn standalone_engine_finds_product_named_appimage_resources() {
        let root = std::env::temp_dir().join(format!(
            "offpdf-appimage-resources-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let engine = root.join("usr/lib/OffPDF/binaries/qpdf");
        std::fs::create_dir_all(engine.parent().unwrap()).unwrap();
        std::fs::write(&engine, b"").unwrap();
        let current = root.join("usr/bin/offpdf");
        assert_eq!(bundled_tool_for_executable(&current, "qpdf"), Some(engine));
        std::fs::remove_dir_all(root).unwrap();
    }
}

/// Locate qpdf without a Tauri handle (Edit PDF `--check`, tests).
pub fn resolve_qpdf_standalone() -> PathBuf {
    let exe = exe_name();

    if let Some(bundled) = bundled_tool_standalone(exe) {
        return bundled;
    }

    // Common absolute install locations. A Finder-launched .app does NOT
    // inherit the shell PATH (so Homebrew/MacPorts dirs are missing), so we
    // probe them explicitly before relying on PATH.
    #[cfg(not(windows))]
    {
        for candidate in [
            "/opt/homebrew/bin/qpdf", // macOS Homebrew (Apple Silicon)
            "/usr/local/bin/qpdf",    // macOS Homebrew (Intel) / common Linux
            "/opt/local/bin/qpdf",    // macOS MacPorts
            "/usr/bin/qpdf",          // Linux distro packages
        ] {
            let p = PathBuf::from(candidate);
            if p.exists() {
                return p;
            }
        }
    }

    // Fall back to PATH (works when launched from a terminal / dev).
    PathBuf::from(exe)
}

/// Locate the qpdf binary. Prefers a bundled copy under `binaries/`, falling
/// back to the system PATH (by returning the bare exe name).
pub fn resolve_qpdf(app: &tauri::AppHandle) -> PathBuf {
    let exe = exe_name();

    // 1. Bundled next to app resources.
    if let Ok(res) = app.path().resource_dir() {
        let candidate = res.join("binaries").join(exe);
        if candidate.exists() {
            return candidate;
        }
    }

    resolve_qpdf_standalone()
}

/// Return the number of pages in `input` via `qpdf --show-npages`.
/// Any failure (spawn, non-zero exit, unparseable output) -> `invalid_pdf`.
pub fn npages(app: &tauri::AppHandle, input: &str) -> Result<u32, AppError> {
    let exe = resolve_qpdf(app);
    let mut cmd = Command::new(exe);
    cmd.arg("--show-npages");
    cmd.arg(input);
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::null());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }

    let output = cmd.output().map_err(|_| AppError::invalid_pdf(input))?;
    if !output.status.success() && output.status.code() != Some(3) {
        return Err(AppError::invalid_pdf(input));
    }

    let text = String::from_utf8_lossy(&output.stdout);
    text.trim()
        .parse::<u32>()
        .map_err(|_| AppError::invalid_pdf(input))
}
