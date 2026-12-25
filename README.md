<p align="center">
  <img src="./src-tauri/icons/128x128.png" width="80" height="80" alt="OffPDF desktop icon">
</p>

<h1 align="center">OffPDF</h1>

<p align="center">
  <strong>Edit the text and images already in your PDF, without uploading it.</strong><br>
  Free, open-source desktop editor for macOS, Windows and Linux.<br>
  Works offline · No account · No telemetry
</p>

<p align="center">
  <a href="https://github.com/McanKul/offpdf/releases/latest"><img src="https://img.shields.io/github/v/release/McanKul/offpdf?label=release" alt="Latest release"></a>
  <a href="https://github.com/McanKul/offpdf/actions/workflows/ci.yml"><img src="https://github.com/McanKul/offpdf/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/McanKul/offpdf" alt="MIT license"></a>
</p>

<p align="center">
  <strong><a href="https://github.com/McanKul/offpdf/releases/latest">Download OffPDF</a></strong>
  · <a href="#edit-an-existing-pdf">Edit a PDF</a>
  · <a href="./PRIVACY.md">Desktop privacy</a>
  · <a href="#mobile-and-browser-tools">Mobile &amp; web</a>
  · <a href="./ROADMAP.md">Roadmap</a>
  · <a href="./CONTRIBUTING.md">Contribute</a>
</p>

Need to correct a date in a contract but only have the PDF? Open it in
**PDF Canvas** and change the existing text directly. The desktop app reads,
previews and saves the document on your computer. You can disconnect from
the internet before you open the file.

**Try it without sharing a personal file:** download the [sample PDF](./docs/assets/orbit.pdf),
change “Orbit” to “Orbital” and move the smaller circle.

| Before | After |
| --- | --- |
| ![The original PDF with the heading Orbit and two purple circles](./docs/assets/pdf-canvas-before.png) | ![The heading now reads Orbital and sits in front of the artwork, with the smaller circle repositioned](./docs/assets/pdf-canvas-after.png) |

## Edit an existing PDF

1. Choose **Edit PDF** on the home screen and open your PDF.
2. With **Select** active, double-click an editable paragraph. Type on the page
   or in the side panel. Use **Reflow** to wrap longer text inside the frame.
3. Choose **Apply** to check the edit. Drag a paragraph or photo to reposition it,
   or use the handles to resize it.
4. Review the preview and choose **Save PDF**. OffPDF writes a new copy and
   leaves the original untouched.

For a quick correction to a single line, use **Edit text** (`E`). **Add text**
puts a new box on the page and leaves the words underneath it intact.
Select a supported photo and choose **Replace** to put a different picture
in the same frame. Use **PDF layers** to change what appears in front, or
group objects to move them together.

What you can edit depends on how the PDF was made. A scan is an image, and OCR
makes it searchable without necessarily making the text editable. An embedded
font can also be missing a letter you need. In a supported paragraph, select
the text and choose **Load device fonts** to pick a local font to embed.
If OffPDF can't verify a change, it explains why.
[Editing guide and limitations](./docs/EDIT_TEXT.md)

### Forms and annotations

Add text, shapes, links or drawings, highlight a passage, or fill interactive
PDF forms. Supported fields include multiline text, checkboxes, radio buttons,
combo boxes and lists. Fields stay interactive unless you flatten them.

<details>
<summary>Flattening options and form limits</summary>

- **Flatten form fields** turns supported form widgets into page content while
  leaving other annotations interactive.
- **Flatten annotations** turns all remaining annotations into non-interactive
  page content. When a PDF contains form fields, OffPDF requires form fields to
  be flattened as part of this operation.

XFA forms are not supported. When combining files, only the first PDF's
AcroForm fields can be filled. Covering text with an image is not redaction.

</details>

## 23 PDF tools

| Organize | Convert | Optimize & secure |
| --- | --- | --- |
| Merge PDFs | Office / HTML to PDF | Compress PDF |
| Split PDF | PDF to Office | Protect PDF |
| Organize pages | PDF to images | Unlock PDF |
| Page numbers | OCR (make searchable) | Repair PDF |
| Watermark | PDF/A (archive) | Edit metadata |
| Crop pages | PDF to text | |
| Stamp / Sign | | |
| Edit PDF | | |
| Poster / tile print | | |
| N-up / Booklet | | |
| Compare PDFs | | |
| Remove blank pages | | |

## Downloads

| Platform | Package | Status |
| --- | --- | --- |
| Windows x64 | [Download from the latest release](https://github.com/McanKul/offpdf/releases/latest) | Unsigned installer; verify the accompanying SHA-256 file |
| macOS 11+ · Apple Silicon | [Download from the latest release](https://github.com/McanKul/offpdf/releases/latest) | Signed and notarized |
| Linux x64 | [Download the latest AppImage](https://github.com/McanKul/offpdf/releases/latest) | Verify the accompanying SHA-256 file |
| Intel Mac | [Build from source](#development) | No published package yet |

The Windows installer is large because it includes the local engines needed to
keep its core workflows offline. The macOS build bundles qpdf, Poppler, and
Tesseract; LibreOffice is optional and only needed for Office and PDF/A tools.

All published binaries are available on the
[Releases page](https://github.com/McanKul/offpdf/releases).

### Windows x64 installer

Download the installer and its matching `.sha256` file from the same release.
In PowerShell, replace `VERSION` with the version you downloaded:

```powershell
Get-FileHash .\OffPDF_VERSION_x64-setup.exe -Algorithm SHA256
Get-Content .\OffPDF_VERSION_x64-setup.exe.sha256
```

Compare the two hashes, ignoring letter case. If they differ, don't run the
installer. A match checks the download, not the publisher's identity. The
installer is [unsigned](./CODE_SIGNING_POLICY.md).

### Linux x64 AppImage

Download both files from the same GitHub release:
`OffPDF_VERSION_x86_64.AppImage` and its `.sha256` file. From the download
directory, verify the checksum, make the file executable, and run it:

```bash
sha256sum -c OffPDF_VERSION_x86_64.AppImage.sha256
chmod +x OffPDF_VERSION_x86_64.AppImage
./OffPDF_VERSION_x86_64.AppImage
```

Replace `VERSION` with the version in that release. The AppImage bundles
qpdf (11 or newer), Poppler's `pdftoppm` and `pdftotext`, and their
non-system shared libraries. Those engines cover core PDF operations,
previews, and verified edits of existing text without a network connection.
Tesseract OCR and LibreOffice are **not** bundled in the Linux AppImage:
install `tesseract-ocr` and the language packs you need for OCR, and
`libreoffice` for Office conversion and PDF/A. OffPDF never downloads them
at runtime.

The package is built on Debian 12 for Linux x86_64. Older distributions,
including Ubuntu 22.04, may have an older glibc and are not yet verified.
AppImages normally need FUSE 2; where FUSE is unavailable, use
`./OffPDF_VERSION_x86_64.AppImage --appimage-extract-and-run` as a slower
fallback. AppImage does not automatically register desktop file associations.

To build and test the same path locally, run
`./scripts/local-linux-appimage.sh`. It uses Docker's Linux x64 platform
(emulation on an Apple Silicon Mac), runs the frontend checks and tests, and
tests the AppImage without network access in a clean container with no
system qpdf or Poppler. Native x64 builds run the full Rust test suite;
emulated builds run focused PDF, existing-text editing, and HEIC tests because
the full suite's time limits are unreliable under emulation. A real x64 Linux
desktop check remains necessary before publishing.

## Mobile and browser tools

- [iPhone and iPad](https://apps.apple.com/app/id6806690233) · [Android](https://play.google.com/store/apps/details?id=com.offpdf.mobile).
  Scan and merge PDFs for free. Mobile Pro adds editing of existing text and
  OCR, with a subscription or lifetime purchase. Documents are processed on the
  device on both plans. [Mobile privacy](https://offpdf.com/mobile/privacy)
- [Free browser tools](https://offpdf.com/tools) merge, split and convert PDFs
  locally in your browser. The site uses analytics, but your documents aren't
  uploaded for processing. [Website privacy](https://offpdf.com/privacy-policy)

This repository contains the MIT-licensed desktop app. The mobile app is a
separate, proprietary product.

## Open With (desktop)

On macOS and Windows, the installer registers OffPDF as an **Open With** handler
for the same types the picker accepts (PDF, images including HEIC/HEIF, and Office).
It is not the silent default PDF app (`bundle.fileAssociations` uses
`rank: Alternate`). Choose OffPDF from Finder or Explorer. On Linux, you can set up the
AppImage association manually.

Opening a file adds it to the workspace without starting a job. If OffPDF is
already running, the existing window comes to the front.

Association metadata lives in `src-tauri/tauri.conf.json`. Full Finder/Explorer
clicks need a packaged build (`npm run tauri:build`) or a local `tauri:dev`
session plus a manual OS association.

## Privacy model

- Documents are processed by local binaries on your machine.
- Preview, search, and editing may pass locally generated page data, thumbnails,
  or extracted text to the bundled interface. This data stays inside the app.
- There is no account system, cloud sync, analytics, telemetry, or remote API.
- The production app uses Tauri's local custom protocol and a restrictive CSP.
- Auto-update is not enabled.

See [PRIVACY.md](./PRIVACY.md) for the plain-language privacy statement.

## Development

### Prerequisites

- Node.js 22.12 or later in the 22.x series (the version line used in CI)
- Rust via `rustup`
- [Tauri v2 platform prerequisites](https://v2.tauri.app/start/prerequisites/)
- `qpdf` 11 or newer for core PDF operations
- Poppler for PDF previews and verification of text edits
- Optional: Tesseract and LibreOffice for the tools listed below

```bash
# macOS
brew install qpdf poppler tesseract
brew install --cask libreoffice

# Debian / Ubuntu
sudo apt install qpdf poppler-utils tesseract-ocr libreoffice
```

Install dependencies and run the desktop app:

```bash
npm ci
npm run tauri:dev
```

Run the frontend checks used by CI:

```bash
npm run check:versions
npm run build
npm test
```

See the [contributor guide](./CONTRIBUTING.md#local-setup) for Rust tests,
paragraph fixtures and how to check edits against saved PDFs.

Create a desktop bundle:

```bash
npm run tauri:build
```

### Local engines

| Engine | Used for |
| --- | --- |
| `qpdf` | Merge, split, organize, encrypt, decrypt, repair, lossless optimization, and writing Edit text changes |
| Poppler (`pdftoppm`, `pdftotext`) | Previews, image export, comparison, text export, lossy compression, and verifying Edit text changes |
| Tesseract | OCR and searchable PDFs |
| LibreOffice | Office conversion and PDF/A export |

<details>
<summary><strong>Project structure</strong></summary>

```text
.
|-- src/                 # React + TypeScript frontend
|   |-- components/      # shared UI, PDF controls, layout, job status
|   |-- features/        # tool-specific screens
|   |-- lib/             # tool registry, validation, Tauri commands
|   |-- routes/          # home, settings, about
|   |-- state/           # Zustand stores
|   `-- styles/
|-- src-tauri/           # Rust backend and Tauri configuration
|   |-- src/
|   |   |-- commands/    # command handlers
|   |   |-- pdf_engine/  # engine resolution and PDF operations
|   |   `-- utils/       # disk, temp, and process helpers
|   `-- tauri.conf.json
`-- public/pdfjs/        # bundled pdf.js assets
```

</details>

## Contributing

If OffPDF helped you, [star the project](https://github.com/McanKul/offpdf) or
share an example of a PDF task you’d like to see supported.

Bug reports, feature ideas, documentation improvements, translations, and code
contributions are welcome. Read [CONTRIBUTING.md](./CONTRIBUTING.md) before
opening a larger change, and check the
[open issues](https://github.com/McanKul/offpdf/issues) for current work.

Please report security-sensitive issues privately as described in
[SECURITY.md](./SECURITY.md).

## Project status

See the [changelog](./CHANGELOG.md) for shipped changes and the
[desktop roadmap](./ROADMAP.md) for work on paragraph selection and fonts.

## License

The desktop app in this repository is [MIT-licensed](./LICENSE). The separate
mobile app is not covered by this repository's license.
