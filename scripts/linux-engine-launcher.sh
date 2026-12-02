#!/usr/bin/env bash

# Tauri resolves these launchers as binaries/qpdf, binaries/pdftoppm, and
# binaries/pdftotext. Keep the bundled libraries private to the child process
# so they cannot change WebKitGTK's library resolution in the main app.
set -euo pipefail

engine="${0##*/}"
case "$engine" in
  qpdf|pdftoppm|pdftotext) ;;
  *)
    echo "Unknown OffPDF engine launcher: $engine" >&2
    exit 1
    ;;
esac

bin_dir="$(cd -- "$(dirname -- "$0")" && pwd -P)"
real_binary="$bin_dir/$engine.bin"
if [[ ! -x "$real_binary" || ! -d "$bin_dir/lib" ]]; then
  echo "Bundled $engine engine or its libraries are missing." >&2
  exit 1
fi

export LD_LIBRARY_PATH="$bin_dir/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
exec "$real_binary" "$@"
