# `docker build --platform linux/amd64 --target builder` on Apple Silicon;
# both stages deliberately use Debian 12, a Tauri v2 AppImage baseline.
FROM node:22-bookworm-slim AS node

FROM rust:1.96-bookworm AS builder

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential ca-certificates clang cmake curl file git libayatana-appindicator3-dev \
    libclang-dev libfuse2 libgtk-3-dev librsvg2-dev libssl-dev \
    libwebkit2gtk-4.1-dev libx265-dev ninja-build nodejs npm patchelf pkg-config poppler-data \
    poppler-utils qpdf wget \
  && rm -rf /var/lib/apt/lists/*

# Debian 12's Node 18 is too old for pdfjs-dist; keep the native Node 22
# binary and npm from the official Debian-based Node image.
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -sf /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm

COPY build-heif.sh /tmp/offpdf-build-heif.sh
RUN bash /tmp/offpdf-build-heif.sh
COPY build-heif-decoder-only.sh /tmp/offpdf-build-heif-decoder-only.sh
RUN bash /tmp/offpdf-build-heif-decoder-only.sh
RUN apt-get update && apt-get install -y --no-install-recommends xdg-utils \
  && rm -rf /var/lib/apt/lists/*

ENV HEIF_BINARIES_DIR=/opt/offpdf-heif
ENV OFFPDF_HEIF_DYNAMIC=1
ENV LD_LIBRARY_PATH=/opt/offpdf-heif/lib
ENV OFFPDF_HEIF_TEST_LIBDIR=/opt/offpdf-heif-test/lib

WORKDIR /work

# Deliberately no qpdf or Poppler in this stage. Smoke with --network none.
FROM debian:12-slim AS smoke

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates dbus-x11 file fontconfig fonts-dejavu-core \
    libasound2 libegl1 libfribidi0 libgbm1 libgles2 libharfbuzz0b \
    xauth xdotool xvfb \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --create-home --uid 10001 offpdf-smoke

USER offpdf-smoke
ENV HOME=/home/offpdf-smoke
WORKDIR /work
