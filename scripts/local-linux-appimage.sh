#!/usr/bin/env bash

# Build and smoke-test the exact Linux x64 release path without publishing it.
# Works on native x64 Linux and on macOS arm64 with Docker amd64 emulation.
set -euo pipefail

if ! command -v docker >/dev/null 2>&1; then
  echo "Docker is required for the local Linux x64 build." >&2
  exit 1
fi

root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dockerfile="$root_dir/scripts/linux-appimage/Dockerfile"
builder_image="offpdf-appimage-builder:local"
smoke_image="offpdf-appimage-smoke:local"

docker build --platform linux/amd64 --target builder \
  -t "$builder_image" -f "$dockerfile" "$root_dir/scripts/linux-appimage"

version="$(docker run --rm --platform linux/amd64 \
  -v "$root_dir:/work:ro" -w /work \
  "$builder_image" node -p "require('./package.json').version")"
artifact="/work/src-tauri/target/release/bundle/appimage/OffPDF_${version}_x86_64.AppImage"
emulated=0
if [[ "$(uname -m)" != "x86_64" ]]; then
  emulated=1
fi

docker run --rm --platform linux/amd64 \
  -e CARGO_BUILD_JOBS=4 \
  -e CARGO_INCREMENTAL=0 \
  -e CARGO_PROFILE_DEV_DEBUG=0 \
  -e CARGO_PROFILE_TEST_DEBUG=0 \
  -e OFFPDF_EMULATED="$emulated" \
  -v "$root_dir:/work" -w /work \
  "$builder_image" bash ./scripts/build-linux-appimage.sh

docker run --rm --platform linux/amd64 \
  -v "$root_dir:/work" -w /work \
  "$builder_image" bash ./scripts/fetch-linux-smoke-heic.sh

docker build --platform linux/amd64 --target smoke \
  -t "$smoke_image" -f "$dockerfile" "$root_dir/scripts/linux-appimage"

# No host qpdf/Poppler and no network in this container: a successful smoke
# test proves that packaged PDF engines are present and usable offline.
docker run --rm --platform linux/amd64 --network none --shm-size=512m \
  -e OFFPDF_REQUIRE_CLEAN_RUNTIME=1 \
  -v "$root_dir:/work:ro" -w /work \
  "$smoke_image" bash ./scripts/smoke-linux-appimage.sh \
  "$artifact" "$version" /work/fixtures/source-edit/text-tj.pdf \
  /work/src-tauri/target/linux-smoke-fixtures/example.heic
