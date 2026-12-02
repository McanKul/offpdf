#!/usr/bin/env bash

# Keep the encoder-enabled libheif for the Rust HEIC fixtures, then replace
# only the production prefix with a decoder-only build. The AppImage must not
# inherit the x265 encoder from its test environment.
set -euo pipefail

prefix=/opt/offpdf-heif
test_prefix=/opt/offpdf-heif-test
test -f "$prefix/lib/libheif.so"
test ! -e "$test_prefix"
cp -a "$prefix" "$test_prefix"

work="$(mktemp -d -t offpdf-heif-decoder.XXXXXXXX)"
trap 'rm -rf -- "$work"' EXIT
archive="$work/libheif-1.23.7.tar.gz"
curl --fail --location --retry 3 --silent --show-error \
  --output "$archive" \
  'https://github.com/strukturag/libheif/releases/download/v1.23.7/libheif-1.23.7.tar.gz'
echo "f7483e818503ea6224c8863e4a56ac02c7089021a98472c811c12aa19faf2475  $archive" |
  sha256sum --check --status
tar -xzf "$archive" -C "$work"

export PKG_CONFIG_PATH="$prefix/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
cmake -S "$work/libheif-1.23.7" -B "$work/heif-build" -G Ninja \
  -DCMAKE_BUILD_TYPE=Release \
  -DBUILD_SHARED_LIBS=ON \
  -DENABLE_PLUGIN_LOADING=OFF \
  -DWITH_LIBDE265=ON \
  -DWITH_LIBDE265_PLUGIN=OFF \
  -DWITH_X265=OFF \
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

test_links="$(LD_LIBRARY_PATH="$test_prefix/lib:$prefix/lib" ldd "$test_prefix/lib/libheif.so")"
final_links="$(LD_LIBRARY_PATH="$prefix/lib" ldd "$prefix/lib/libheif.so")"
if grep -q 'not found' <<< "$test_links" || grep -q 'not found' <<< "$final_links"; then
  echo 'libheif has an unresolved shared library.' >&2
  exit 1
fi
grep -q 'libx265.so' <<< "$test_links"
grep -Eq "libde265[.]so[^ ]* => $prefix/lib/" <<< "$final_links"
if grep -q 'libx265.so' <<< "$final_links"; then
  echo 'Decoder-only libheif still links x265.' >&2
  exit 1
fi
echo 'Built a decoder-only libheif for the AppImage; encoder remains test-only.'
