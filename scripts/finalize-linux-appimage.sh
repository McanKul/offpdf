#!/usr/bin/env bash

# Repack Tauri's complete AppDir with relocatable icon metadata. Tauri 2.11
# creates an absolute .DirIcon link, which can also collide with the lowercase
# desktop icon name on a case-insensitive macOS bind mount. The staging copy
# lives on the Linux filesystem rather than in the mounted source tree.
set -euo pipefail

fail() {
  echo "Linux AppImage finalization: $*" >&2
  exit 1
}

[[ $# -eq 3 ]] || fail "usage: $0 APPDIR OUTPUT_APPIMAGE TAURI_APPIMAGE_PLUGIN"
[[ "$(uname -s)" == "Linux" && "$(uname -m)" == "x86_64" ]] ||
  fail "requires Linux x86_64"

appdir="$(readlink -f -- "$1")"
output="$2"
plugin="$(readlink -f -- "$3")"
[[ -d "$appdir" && -x "$appdir/AppRun" && -x "$appdir/usr/bin/offpdf" ]] ||
  fail "Tauri AppDir is incomplete: $appdir"
[[ "$output" == *.AppImage && -d "$(dirname -- "$output")" && ! -e "$output" ]] ||
  fail "output path must be a new .AppImage file: $output"
[[ -x "$plugin" ]] || fail "Tauri's cached appimagetool plugin is missing: $plugin"

mapfile -t desktop_files < <(find "$appdir/usr/share/applications" -maxdepth 1 \
  -type f -name '*.desktop' -print)
[[ ${#desktop_files[@]} -eq 1 ]] || fail "expected one desktop file in AppDir"
icon_name="$(sed -n 's/^Icon=//p' "${desktop_files[0]}" | head -n 1)"
[[ "$icon_name" =~ ^[A-Za-z0-9_-]+$ && -e "$appdir/$icon_name.png" ]] ||
  fail "desktop icon is missing or unsafe: $icon_name"

stage="$(mktemp -d -t offpdf-appimage-finalize.XXXXXXXX)"
trap 'rm -rf -- "$stage"' EXIT
mkdir -p "$stage/AppDir" "$stage/plugin"
cp -a --no-preserve=xattr "$appdir"/. "$stage/AppDir"/
if [[ -e "$stage/AppDir/.DirIcon" && ! -L "$stage/AppDir/.DirIcon" ]]; then
  fail "refusing to replace a non-link .DirIcon"
fi
ln -sfn "$icon_name.png" "$stage/AppDir/.DirIcon"
[[ -e "$stage/AppDir/.DirIcon" ]] || fail "final icon link is broken"

(cd "$stage/plugin" && "$plugin" --appimage-extract >/dev/null)
appimagetool="$stage/plugin/squashfs-root/usr/bin/appimagetool"
[[ -x "$appimagetool" ]] || fail "appimagetool was not extracted"
ARCH=x86_64 "$appimagetool" "$stage/AppDir" "$output"
[[ -x "$output" ]] || fail "AppImage was not created: $output"
echo "Finalized relocatable AppImage: $output"
