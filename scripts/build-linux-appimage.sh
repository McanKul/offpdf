#!/usr/bin/env bash

# Build a versioned Linux x64 AppImage on Debian 12 x64 (or in the matching
# local Docker builder), never on macOS. Older glibc baselines are unverified.
set -euo pipefail

if [[ "$(uname -s)" != "Linux" || "$(uname -m)" != "x86_64" ]]; then
  echo "Linux x86_64 is required to build the AppImage." >&2
  exit 1
fi

for tool in node npm cargo file sha256sum; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "Missing build tool: $tool" >&2
    exit 1
  fi
done

node_major="$(node -p 'Number(process.versions.node.split(".")[0])')"
if (( node_major < 20 )); then
  echo "Node.js 20 or newer is required; found $(node --version)." >&2
  exit 1
fi

root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root_dir"

version="$(node -p "require('./package.json').version")"
bundle_dir="$root_dir/src-tauri/target/release/bundle/appimage"
artifact_name="OffPDF_${version}_x86_64.AppImage"
if [[ -d "$bundle_dir" ]]; then
  existing_artifact="$(find "$bundle_dir" -maxdepth 1 -type f \
    \( -name '*.AppImage' -o -name '*.AppImage.sha256' \) -print -quit)"
  if [[ -n "$existing_artifact" ]]; then
    echo "Refusing to overwrite an existing AppImage artifact: $existing_artifact" >&2
    exit 1
  fi
fi

npm ci
npm run check:versions
npm run build
npm test
cargo check --locked --manifest-path src-tauri/Cargo.toml

test_log="$(mktemp -t offpdf-linux-rust-tests.XXXXXX)"
bundle_log="$(mktemp -t offpdf-linux-bundle.XXXXXX)"
trap 'rm -f -- "$test_log" "$bundle_log"' EXIT
test_library_path="${LD_LIBRARY_PATH:-}"
if [[ -n "${OFFPDF_HEIF_TEST_LIBDIR:-}" ]]; then
  test_library_path="${OFFPDF_HEIF_TEST_LIBDIR}${test_library_path:+:$test_library_path}"
fi
if [[ -n "$test_library_path" ]]; then
  test_env=(env "LD_LIBRARY_PATH=$test_library_path")
else
  test_env=(env -u LD_LIBRARY_PATH)
fi
if [[ "${OFFPDF_EMULATED:-0}" == "1" ]]; then
  # Foreign-arch emulation changes missing-executable errors and makes the
  # suite's CPU-time limits meaningless. The native x64 CI path still runs all
  # Rust tests; locally we gate the PDF/HEIC paths and the package smoke test.
  echo "Cross-architecture emulation: running focused Rust tests; full suite requires native x64 Linux."
  tests=(
    'pdf_engine::compress::tests::heic_and_heif_complete_the_jpeg_and_pdf_pipeline'
    'pdf_engine::compress::tests::decode_heif_rejects_invalid_and_truncated_files_without_panicking'
    'pdf_engine::qpdf::appimage_tests::standalone_engine_finds_product_named_appimage_resources'
    'pdf_engine::text_edit::tests_e2e::fonts::e2e_01_corpus_text_tj_hi_becomes_hello'
    'pdf_engine::text_edit::tests_e2e::save::e2e_18_the_old_text_is_not_recoverable_from_the_file'
  )
  for test_name in "${tests[@]}"; do
    one_log="$(mktemp -t offpdf-linux-rust-test.XXXXXX)"
    "${test_env[@]}" OFFPDF_REQUIRE_ENGINES=1 \
      cargo test --locked --manifest-path src-tauri/Cargo.toml --lib \
      "$test_name" -- --exact --nocapture 2>&1 | tee "$one_log"
    grep -q '^running 1 test$' "$one_log" || {
      echo "Expected exactly one Rust test for $test_name." >&2
      exit 1
    }
    cat "$one_log" >> "$test_log"
    rm -f -- "$one_log"
  done
else
  "${test_env[@]}" OFFPDF_REQUIRE_ENGINES=1 \
    cargo test --locked --manifest-path src-tauri/Cargo.toml --lib -- --nocapture 2>&1 |
    tee "$test_log"
fi
if grep -q 'skip:' "$test_log"; then
  echo "Rust tests skipped a required PDF engine." >&2
  grep 'skip:' "$test_log" >&2
  exit 1
fi

"$root_dir/scripts/prepare-linux-x64.sh"

# Tauri 2.11's AppDir uses an absolute .DirIcon link. On a case-insensitive
# macOS bind mount, the product-name icon and the lowercase desktop icon also
# collide, so appimagetool cannot create the link and Tauri reports failure.
# Repack the complete AppDir on the container's case-sensitive filesystem in
# both cases; accept a Tauri failure only for this exact known icon error.
appdir="$bundle_dir/OffPDF.AppDir"
if npm run tauri:build -- --bundles appimage -v 2>&1 | tee "$bundle_log"; then
  :
elif grep -Fq 'Could not symlink .DirIcon' "$bundle_log"; then
  echo "Tauri's .DirIcon packaging error detected; finalizing the complete AppDir separately."
else
  echo "Tauri AppImage bundling failed for a reason other than .DirIcon." >&2
  exit 1
fi

mapfile -d '' original_appimages < <(find "$bundle_dir" -maxdepth 1 -type f \
  -name '*.AppImage' -print0)
if (( ${#original_appimages[@]} > 0 )); then
  original_dir="$bundle_dir/tauri-original"
  mkdir -p "$original_dir"
  for original in "${original_appimages[@]}"; do
    destination="$original_dir/$(basename -- "$original")"
    [[ ! -e "$destination" ]] || {
      echo "Refusing to overwrite $destination." >&2
      exit 1
    }
    mv -- "$original" "$destination"
  done
fi

artifact_path="$bundle_dir/$artifact_name"
bash "$root_dir/scripts/finalize-linux-appimage.sh" \
  "$appdir" "$artifact_path" \
  "${HOME}/.cache/tauri/linuxdeploy-plugin-appimage.AppImage"

mapfile -d '' appimages < <(find "$bundle_dir" -maxdepth 1 -type f -name '*.AppImage' -print0)
if [[ "${#appimages[@]}" -ne 1 ]]; then
  echo "Expected exactly one AppImage in $bundle_dir, found ${#appimages[@]}." >&2
  exit 1
fi

[[ "${appimages[0]}" == "$artifact_path" ]] || {
  echo "Unexpected AppImage after finalization: ${appimages[0]}." >&2
  exit 1
}
chmod 755 "$artifact_path"

if [[ -e "$artifact_path.sha256" ]]; then
  echo "Refusing to overwrite $artifact_path.sha256." >&2
  exit 1
fi
(cd "$bundle_dir" && sha256sum "$artifact_name" > "$artifact_name.sha256")

echo "Built $artifact_path"
echo "Checksum: $artifact_path.sha256"
