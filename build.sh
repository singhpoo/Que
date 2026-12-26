#!/bin/sh
set -eu
cd "$(dirname "$0")"
cargo build --release "$@"
mkdir -p bin
cp "${CARGO_TARGET_DIR:-target}/release/que" bin/que.tmp
mv bin/que.tmp bin/que
