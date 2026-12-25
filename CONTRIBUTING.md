# Contributing

Thanks for helping make OffPDF better.

OffPDF is intentionally local-first. Contributions should preserve the core
promise: user files stay on the user's machine.

## Branch and pull request workflow

`development` is the integration branch for ongoing work. `main` contains the
latest release-ready code.

1. Fork the repository and create your branch from `development`.
2. Keep the change focused and add or update tests where practical.
3. Open the pull request against `McanKul/offpdf:development`, not `main`.
4. Link the related issue and explain how you verified the change.

Check the [roadmap](./ROADMAP.md) and [open issues](https://github.com/McanKul/offpdf/issues)
before starting a larger change. If an issue already covers your idea, leave
a short note there. Otherwise, open one and describe the task you want to
make easier. A sample made with dummy text is more useful than a private PDF.

If you spot a security problem, use the [private reporting instructions](./SECURITY.md)
instead of opening an issue.

## Before opening a pull request

- Keep changes focused and easy to review.
- Update docs when behavior, setup, packaging, or privacy expectations change.
- Do not commit build artifacts, downloaded engine binaries, signing
  certificates, secrets, or local config.
- Avoid adding network features, telemetry, analytics, or cloud dependencies.
  If a change needs network access, open an issue first and explain the user
  benefit and privacy impact.
- Review licenses before adding PDF engines or bundling third-party binaries.

## Local Setup

Use Node 22.12 or newer in the 22.x series, stable Rust and the
[desktop prerequisites](./README.md#prerequisites). From the repository root:

```bash
npm ci
npm run tauri:dev
```

### Checks

Run the frontend checks before submitting a code change:

```bash
npm run check:versions
npm run build
npm test
```

For Rust changes, build the frontend first, then run:

```bash
cargo check --manifest-path src-tauri/Cargo.toml
OFFPDF_REQUIRE_ENGINES=1 cargo test --manifest-path src-tauri/Cargo.toml --lib -- --nocapture
```

Text-edit verification tests need qpdf ≥ 11 and Poppler (`pdftotext`,
`pdftoppm`). Set `OFFPDF_REQUIRE_ENGINES=1` to make missing engines fail instead
of skip. CI installs both, sets the variable, and fails when any Rust test prints
a `skip:` line. Edit text's design, reason codes and module map are in
[docs/EDIT_TEXT.md](./docs/EDIT_TEXT.md); adding a reason code, a font class or a
producer fixture, and regenerating benchmarks and goldens are in
[src/lib/editor/EDIT_MODEL.md](./src/lib/editor/EDIT_MODEL.md#edit-text-contributor-workflow).

`npm run check:versions` verifies that the release version matches in
`package.json`, both root version fields in `package-lock.json`,
`src-tauri/Cargo.toml`, the OffPDF entry in `src-tauri/Cargo.lock`, and
`src-tauri/tauri.conf.json`. Update these together when changing the version.
CI runs this check on pull requests and reports mismatched files and values.

### Working on PDF Canvas

- Start with the [sample PDF](./docs/assets/orbit.pdf) or a small synthetic
  document. Check undo and redo, save a copy, reopen it and compare it to the
  preview. For text edits, check search and selection as well as appearance.
- For paragraph detection, validate the [labelled fixtures](./fixtures/paragraph-layout/README.md)
  with the same command CI uses:

  ```bash
  LC_ALL=C python3 -m unittest discover -s fixtures/paragraph-layout -p 'test_layout.py'
  ```

- If an edit is newly accepted or refused, run `npm run report:editability`.
  Inspect the [report and baseline](./fixtures/editability/README.md) and
  explain any intended change in the PR. Don't refresh the baseline just to
  make a failing check pass.

## Engineering guidelines

- Prefer existing UI and command patterns.
- Prefer file paths for core operations. If a preview or editor needs document
  data in the interface, keep it local and limit it to the smallest page-level
  payload required.
- Spawn local tools with argument arrays, not shell strings.
- Keep temporary files in the app temp area and clean them up after jobs.
- Make errors actionable for non-technical users.

## Pull request checklist

- The app still works offline.
- User files are not uploaded or logged.
- New dependencies have compatible licenses.
- `npm run build` passes.
- `npm test` passes.
- `cargo check --manifest-path src-tauri/Cargo.toml` passes for Rust changes.
- Rust library tests pass with the PDF engines enabled for Rust changes.
- Documentation is updated when needed.
