#!/usr/bin/env bash

# Build the HEIC decoder/encoder on the AppImage's Debian 12 baseline.
# The upstream prebuilt static archive targets newer glibc/libstdc++.
set -euo pipefail

prefix=/opt/offpdf-heif
work="$(mktemp -d -t offpdf-heif.XXXXXXXX)"
trap 'rm -rf -- "$work"' EXIT

fetch_source() {
  local url="$1" expected="$2" archive="$3"
  curl --fail --location --retry 3 --silent --show-error \
    --output "$work/$archive" "$url"
  echo "$expected  $work/$archive" | sha256sum --check --status
  tar -xzf "$work/$archive" -C "$work"
}

fetch_source \
  'https://github.com/strukturag/libde265/releases/download/v1.1.3/libde265-1.1.3.tar.gz' \
  '554228bd17788c99a7e63b37ab5634722190e6e2bf60c1dcb01cef328e133905' \
  'libde265-1.1.3.tar.gz'
fetch_source \
  'https://github.com/strukturag/libheif/releases/download/v1.23.7/libheif-1.23.7.tar.gz' \
  'f7483e818503ea6224c8863e4a56ac02c7089021a98472c811c12aa19faf2475' \
  'libheif-1.23.7.tar.gz'

cmake -S "$work/libde265-1.1.3" -B "$work/de265-build" -G Ninja \
  -DCMAKE_BUILD_TYPE=Release \
  -DBUILD_SHARED_LIBS=ON \
  -DENABLE_SDL=OFF \
  -DENABLE_ENCODER=OFF \
  -DENABLE_SHERLOCK265=OFF \
  -DCMAKE_INSTALL_PREFIX="$prefix" \
  -DCMAKE_INSTALL_LIBDIR=lib
cmake --build "$work/de265-build" --parallel 4
cmake --install "$work/de265-build"

export PKG_CONFIG_PATH="$prefix/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
cmake -S "$work/libheif-1.23.7" -B "$work/heif-build" -G Ninja \
  -DCMAKE_BUILD_TYPE=Release \
  -DBUILD_SHARED_LIBS=ON \
  -DENABLE_PLUGIN_LOADING=OFF \
  -DWITH_LIBDE265=ON \
  -DWITH_LIBDE265_PLUGIN=OFF \
  -DWITH_X265=ON \
  -DWITH_X265_PLUGIN=OFF \
  -DWITH_X264=OFF \
  -DWITH_OpenH264_DECODER=OFF \
  -DWITH_AOM_DECODER=OFF \
  -DWITH_AOM_ENCODER=OFF \
  -DWITH_EXAMPLES=OFF \
  -DWITH_GDK_PIXBUF=OFF \
  -DBUILD_DOCUMENTATION=OFF \
  -DBUILD_TESTING=OFF \
  -DCMAKE_PREFIX_PATH="$prefix" \
  -DCMAKE_INSTALL_PREFIX="$prefix" \
  -DCMAKE_INSTALL_LIBDIR=lib
cmake --build "$work/heif-build" --parallel 4
cmake --install "$work/heif-build"

test -f "$prefix/include/libheif/heif.h"
test -f "$prefix/lib/libheif.so"
test -f "$prefix/lib/libde265.so"
ldd "$prefix/lib/libheif.so" | grep -q 'libde265.so'
ldd "$prefix/lib/libheif.so" | grep -q 'libx265.so'
echo "Built Debian 12 libheif $(pkg-config --modversion libheif) with HEVC codecs."
