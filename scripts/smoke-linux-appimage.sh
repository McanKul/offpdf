#!/usr/bin/env bash

# Run this inside an x86_64 Linux environment. A clean container with no
# system qpdf or Poppler and no network is the intended release gate.
set -euo pipefail

usage() {
  echo "Usage: $0 APPIMAGE_PATH VERSION FIXTURE_PDF FIXTURE_HEIC" >&2
  exit 2
}

fail() {
  echo "AppImage smoke test: $*" >&2
  exit 1
}

[[ $# -eq 4 ]] || usage
[[ "$(uname -s)" == "Linux" && "$(uname -m)" == "x86_64" ]] ||
  fail "requires Linux x86_64 (use docker --platform linux/amd64 on an ARM Mac)"

for tool in file sha256sum find readlink timeout xvfb-run dbus-run-session xdotool ldd; do
  command -v "$tool" >/dev/null 2>&1 || fail "missing smoke-test tool: $tool"
done

appimage="$(readlink -f -- "$1")"
fixture="$(readlink -f -- "$3")"
heic_fixture="$(readlink -f -- "$4")"
version="$2"
expected_name="OffPDF_${version}_x86_64.AppImage"
[[ -f "$appimage" && -x "$appimage" ]] || fail "missing executable AppImage: $appimage"
[[ -f "$fixture" ]] || fail "missing PDF fixture: $fixture"
[[ -f "$heic_fixture" ]] || fail "missing HEIC fixture: $heic_fixture"
case "$(file -b --mime-type "$heic_fixture")" in
  image/heic|image/heif) ;;
  *) fail "HEIC fixture does not look like a HEIC image" ;;
esac
[[ "$(basename -- "$appimage")" == "$expected_name" ]] ||
  fail "expected $expected_name, got $(basename -- "$appimage")"

checksum_file="${appimage}.sha256"
[[ -f "$checksum_file" ]] || fail "missing checksum: $checksum_file"
[[ "$(wc -l < "$checksum_file")" -eq 1 ]] || fail "checksum must contain exactly one line"
read -r expected_hash checksum_name < "$checksum_file"
[[ "$expected_hash" =~ ^[0-9a-f]{64}$ && "$checksum_name" == "$expected_name" ]] ||
  fail "checksum must name $expected_name and contain a lowercase SHA-256 digest"
actual_hash="$(sha256sum "$appimage" | cut -d ' ' -f 1)"
[[ "$actual_hash" == "$expected_hash" ]] || fail "SHA-256 does not match"
file -b "$appimage" | grep -Eq 'ELF 64-bit.*x86-64' || fail "AppImage runtime is not x86_64 ELF"

if [[ "${OFFPDF_REQUIRE_CLEAN_RUNTIME:-0}" == "1" ]]; then
  for tool in qpdf pdftoppm pdftotext; do
    if command -v "$tool" >/dev/null 2>&1; then
      fail "clean runtime unexpectedly has system $tool; bundled-engine test would be masked"
    fi
  done
fi

work="$(mktemp -d -t offpdf-appimage-smoke.XXXXXX)"
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/cache"
if ! (cd "$work" && "$appimage" --appimage-extract > "$work/extract.log" 2>&1); then
  sed -n '1,80p' "$work/extract.log" >&2
  fail "could not extract AppImage without FUSE"
fi
appdir="$work/squashfs-root"
[[ -x "$appdir/usr/bin/offpdf" ]] || fail "packaged OffPDF executable is missing"
file -b "$appdir/usr/bin/offpdf" | grep -Eq 'ELF 64-bit.*x86-64' ||
  fail "packaged OffPDF executable is not x86_64 ELF"
[[ -e "$appdir/.DirIcon" ]] || fail "packaged AppImage icon link is broken"
if [[ -L "$appdir/.DirIcon" && "$(readlink "$appdir/.DirIcon")" == /* ]]; then
  fail "packaged AppImage icon points to the build machine"
fi

# HEIC/HEIF is decoded in Rust (heifer, #14): no C HEIF/HEVC library may be bundled or linked.
for library in libheif libde265 libx265; do
  if find "$appdir/usr/lib" \( -type f -o -type l \) -name "$library.so*" -print -quit | grep -q .; then
    fail "packaged AppImage still bundles $library"
  fi
done
if ldd "$appdir/usr/bin/offpdf" 2>/dev/null | grep -Eq 'lib(heif|de265|x265)[.]so'; then
  fail "packaged OffPDF executable still links a C HEIF/HEVC library"
fi

mapfile -t qpdf_paths < <(find "$appdir/usr/lib" -type f -path '*/binaries/qpdf' -print)
[[ ${#qpdf_paths[@]} -eq 1 ]] || fail "expected one bundled qpdf under usr/lib, found ${#qpdf_paths[@]}"
engine_dir="$(dirname -- "${qpdf_paths[0]}")"

for tool in qpdf pdftoppm pdftotext; do
  [[ -x "$engine_dir/$tool" && -x "$engine_dir/$tool.bin" ]] ||
    fail "bundled $tool or its real binary is missing/not executable"
  file -b "$engine_dir/$tool.bin" | grep -Eq 'ELF 64-bit.*x86-64' ||
    fail "bundled $tool is not x86_64 ELF"
  dependencies="$(LD_LIBRARY_PATH="$engine_dir/lib" ldd "$engine_dir/$tool.bin")" ||
    fail "could not inspect bundled $tool shared libraries"
  if grep -q 'not found' <<< "$dependencies"; then
    fail "bundled $tool has unresolved shared libraries"
  fi
done

dependencies="$(LD_LIBRARY_PATH="$engine_dir/lib" ldd "$engine_dir/qpdf.bin")"
grep -Eq "libqpdf[^ ]* => $engine_dir/lib/" <<< "$dependencies" ||
  fail "qpdf is using an external libqpdf"
for tool in pdftoppm pdftotext; do
  dependencies="$(LD_LIBRARY_PATH="$engine_dir/lib" ldd "$engine_dir/$tool.bin")"
  grep -Eq "libpoppler[^ ]* => $engine_dir/lib/" <<< "$dependencies" ||
    fail "$tool is using an external libpoppler"
done

"$engine_dir/qpdf" --version >/dev/null
"$engine_dir/pdftoppm" -v >/dev/null 2>&1
"$engine_dir/pdftotext" -v >/dev/null 2>&1

pages="$("$engine_dir/qpdf" --show-npages "$fixture")"
[[ "$pages" =~ ^[0-9]+$ && "$pages" -gt 0 ]] || fail "qpdf could not count fixture pages"
"$engine_dir/qpdf" "$fixture" "$work/roundtrip.pdf"
"$engine_dir/qpdf" --check "$work/roundtrip.pdf" >/dev/null 2>&1 ||
  fail "qpdf round-trip check failed"
"$engine_dir/pdftoppm" -f 1 -l 1 -scale-to 256 -singlefile -png \
  "$fixture" "$work/preview" >/dev/null 2>&1
[[ "$(file -b --mime-type "$work/preview.png")" == "image/png" ]] ||
  fail "pdftoppm did not render a PNG"
"$engine_dir/pdftotext" -f 1 -l 1 "$fixture" "$work/text.txt"
grep -q '[[:graph:]]' "$work/text.txt" || fail "pdftotext produced no text"

# Docker normally has no FUSE device. Extract-and-run exercises the AppImage
# runtime without granting --privileged or access to /dev/fuse. Requiring a
# mapped X11 window and completed HEIC conversion avoid treating a hung
# extraction or UI-only launch as a successful startup.
set +e
# The quoted script runs inside Xvfb and receives paths as positional args.
# shellcheck disable=SC2016
timeout --signal=TERM --kill-after=3s 90s \
  dbus-run-session -- xvfb-run -a bash -c '
    set -euo pipefail
    APPIMAGE_EXTRACT_AND_RUN=1 \
      XDG_CACHE_HOME="$3" \
      WEBKIT_DISABLE_COMPOSITING_MODE=1 \
      GDK_BACKEND=x11 \
      "$1" "$4" > "$2" 2>&1 &
    app_pid=$!
    trap "kill $app_pid 2>/dev/null || true" EXIT
    saw_window=0
    for ((attempt=0; attempt<75; attempt++)); do
      if xdotool search --onlyvisible --name "OffPDF" >/dev/null 2>&1; then
        saw_window=1
        pdf="$(find "$3" -type f -name example.pdf -print -quit 2>/dev/null)"
        jpeg="$(find "$3" -type f -name page.jpg -print -quit 2>/dev/null)"
        if [[ -s "$pdf" && -s "$jpeg" ]]; then
          sleep 5
          if kill -0 "$app_pid" 2>/dev/null &&
            xdotool search --onlyvisible --name "OffPDF" >/dev/null 2>&1; then
            exit 0
          fi
        fi
      elif [[ "$saw_window" -eq 1 ]]; then
        echo "OffPDF window disappeared during startup" >&2
        exit 2
      fi
      if ! kill -0 "$app_pid" 2>/dev/null; then
        wait "$app_pid"
        exit 1
      fi
      sleep 1
    done
    echo "OffPDF window or HEIC-to-PDF result did not appear" >&2
    exit 2
  ' _ "$appimage" "$work/gui.log" "$work/cache" "$heic_fixture"
status=$?
set -e
if [[ "$status" -ne 0 ]]; then
  sed -n '1,120p' "$work/gui.log" >&2
  fail "GUI window startup failed (exit $status)"
fi

converted_pdf="$(find "$work/cache" -type f -name example.pdf -print -quit)"
[[ -s "$converted_pdf" ]] || fail "HEIC import produced no PDF"
"$engine_dir/qpdf" --check "$converted_pdf" >/dev/null 2>&1 ||
  fail "HEIC conversion produced an invalid PDF"
[[ "$("$engine_dir/qpdf" --show-npages "$converted_pdf")" == "1" ]] ||
  fail "HEIC conversion did not produce one page"

echo "AppImage smoke passed: $expected_name; bundled PDF and HEIC engines work offline."
