#!/usr/bin/env bash

# Fetch a real HEIC fixture for the offline, packaged-app smoke test.
# This is build-time only; the application itself never downloads files.
set -euo pipefail

root_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
fixture_dir="$root_dir/src-tauri/target/linux-smoke-fixtures"
fixture="$fixture_dir/example.heic"
expected='7f8b363e4936c0666a25f64f3a92fda10bd8e5453be4592530b65a55dd98f3f2'
url='https://raw.githubusercontent.com/strukturag/libheif/v1.23.7/examples/example.heic'

if [[ -f "$fixture" ]]; then
  echo "$expected  $fixture" | sha256sum --check --status || {
    echo "Existing HEIC fixture has an unexpected checksum: $fixture" >&2
    exit 1
  }
  exit 0
fi

mkdir -p "$fixture_dir"
temp="$(mktemp "$fixture_dir/.example.heic.XXXXXXXX")"
trap 'rm -f -- "$temp"' EXIT
curl --fail --location --retry 3 --silent --show-error --output "$temp" "$url"
echo "$expected  $temp" | sha256sum --check --status
chmod 644 "$temp"
mv -- "$temp" "$fixture"
echo "Verified HEIC smoke fixture: $fixture"
