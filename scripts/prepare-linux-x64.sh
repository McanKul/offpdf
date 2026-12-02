#!/usr/bin/env bash

# Prepare private, portable qpdf and Poppler engines for the Linux AppImage.
# Run on native Linux x86_64 after installing qpdf >= 11, poppler-utils,
# patchelf, file, and the application's build dependencies.
set -euo pipefail

die() {
  echo "Linux engine preparation: $*" >&2
  exit 1
}

[[ "$(uname -s)" == "Linux" && "$(uname -m)" == "x86_64" ]] ||
  die "requires Linux x86_64 (run inside an amd64 container on an arm64 Mac)."

for tool in qpdf pdftoppm pdftotext patchelf ldd file install cmp diff; do
  command -v "$tool" >/dev/null 2>&1 || die "missing required tool: $tool"
done

root_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
bin_dir="$root_dir/src-tauri/binaries"
share_dir="$root_dir/src-tauri/share"
launcher="$root_dir/scripts/linux-engine-launcher.sh"
[[ -f "$launcher" && -d "$bin_dir" && -d "$share_dir" ]] ||
  die "repository engine directories or launcher are missing."

assert_clean_dir() {
  local target="$1"
  local found
  found="$(find "$target" -mindepth 1 ! -name .gitkeep -print -quit)"
  [[ -z "$found" ]] || die "refusing to overwrite existing content: $found"
}

version_line="$(qpdf --version)"
version_re='([0-9]+)\.([0-9]+)(\.[0-9]+)?'
[[ "$version_line" =~ $version_re ]] || die "could not read qpdf version: $version_line"
major="${BASH_REMATCH[1]}"
(( major >= 11 )) ||
  die "qpdf >= 11 is required for existing-text editing; found $version_line"

stage_root="$(mktemp -d -t offpdf-linux-engines.XXXXXXXX)"
trap 'rm -rf -- "$stage_root"' EXIT
stage_bin="$stage_root/binaries"
stage_share="$stage_root/share"
mkdir -p "$stage_bin/lib" "$stage_share"

require_x64_elf() {
  local target="$1"
  local description
  description="$(LC_ALL=C file -bL "$target")"
  [[ "$description" == *"ELF 64-bit"* && "$description" == *"x86-64"* ]] ||
    die "not an x86_64 ELF: $target ($description)"
}

declare -a queue=()
for tool in qpdf pdftoppm pdftotext; do
  source_path="$(command -v "$tool")"
  [[ -f "$source_path" && -x "$source_path" ]] || die "not an executable file: $source_path"
  require_x64_elf "$source_path"
  install -m 0755 "$source_path" "$stage_bin/$tool.bin"
  install -m 0755 "$launcher" "$stage_bin/$tool"
  queue+=("$source_path")
done

# `ldd` supplies the required SONAMEs and their resolved paths. Copy each
# non-glibc dependency under its SONAME, then scan it too so dependencies of
# libqpdf/libpoppler (not just the command binaries) are included.
is_system_runtime() {
  case "$1" in
    linux-vdso.so.*|ld-linux*.so.*|libc.so.*|libm.so.*|libpthread.so.*|\
    libdl.so.*|librt.so.*|libutil.so.*|libresolv.so.*|libanl.so.*|libmvec.so.*)
      return 0
      ;;
  esac
  return 1
}

declare -A scanned=()
dependency_re='^[[:space:]]*([^[:space:]]+)[[:space:]]+=>[[:space:]]+(/[^[:space:]]+)'
missing_re='=>[[:space:]]+not[[:space:]]+found'
index=0
while (( index < ${#queue[@]} )); do
  source_path="${queue[$index]}"
  (( index += 1 ))
  [[ -z "${scanned[$source_path]+yes}" ]] || continue
  scanned["$source_path"]=1
  ldd_output="$(LC_ALL=C ldd "$source_path")" || die "ldd failed for $source_path"

  while IFS= read -r line; do
    [[ "$line" =~ $missing_re ]] && die "unresolved dependency in $source_path: $line"
    [[ "$line" =~ $dependency_re ]] || continue
    soname="${BASH_REMATCH[1]}"
    resolved="${BASH_REMATCH[2]}"
    is_system_runtime "$soname" && continue
    [[ "$soname" != */* && "$soname" != *..* && -f "$resolved" ]] ||
      die "invalid dependency in $source_path: $line"
    require_x64_elf "$resolved"
    destination="$stage_bin/lib/$soname"
    if [[ -e "$destination" ]]; then
      cmp -s "$resolved" "$destination" ||
        die "conflicting libraries for $soname: $resolved"
    else
      install -m 0644 "$resolved" "$destination"
      queue+=("$resolved")
    fi
  done <<< "$ldd_output"
done

for tool in qpdf pdftoppm pdftotext; do
  # $ORIGIN is interpreted by the ELF loader.
  # shellcheck disable=SC2016
  patchelf --set-rpath '$ORIGIN/lib' "$stage_bin/$tool.bin"
done
while IFS= read -r -d '' library; do
  # shellcheck disable=SC2016
  patchelf --set-rpath '$ORIGIN' "$library"
done < <(find "$stage_bin/lib" -maxdepth 1 -type f -print0)

if [[ -d /usr/share/poppler ]]; then
  mkdir -p "$stage_share/poppler"
  cp -aL /usr/share/poppler/. "$stage_share/poppler/"
fi

for tool in qpdf pdftoppm pdftotext; do
  if [[ "$tool" == "qpdf" ]]; then
    "$stage_bin/$tool" --version >/dev/null 2>&1 ||
      die "bundled $tool cannot start with its copied libraries"
  else
    "$stage_bin/$tool" -v >/dev/null 2>&1 ||
      die "bundled $tool cannot start with its copied libraries"
  fi
done

# Re-check immediately before publishing the prepared files. Existing output
# belongs to the user and is never deleted or replaced by this script.
if diff -qr --exclude=.gitkeep "$stage_bin" "$bin_dir" >/dev/null 2>&1 &&
  diff -qr --exclude=.gitkeep "$stage_share" "$share_dir" >/dev/null 2>&1; then
  echo "Linux x86_64 engines are already prepared and match the current builder."
  exit 0
fi

assert_clean_dir "$bin_dir"
assert_clean_dir "$share_dir"
cp -a "$stage_bin"/. "$bin_dir"/
cp -a "$stage_share"/. "$share_dir"/

echo "Prepared Linux x86_64 qpdf and Poppler engines in $bin_dir."
