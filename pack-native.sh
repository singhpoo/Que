#!/bin/sh
set -eu
cd "$(dirname "$0")"
sh build.sh --locked "$@"
platform=$(uname -s | tr '[:upper:]' '[:lower:]')
arch=$(uname -m)
mkdir -p dist
archive="dist/que-native-$platform-$arch.tgz"
COPYFILE_DISABLE=1 tar -czf "$archive" \
  bin/que NATIVE.md CONTROLS.md WORKFLOW.md ENGINES.md TESTING.md PARALLEL.md NODE.md \
  package.json que.py que.mjs que.d.mts view.mjs view.d.mts instructions.txt \
  examples/appointments.mjs examples/flight-form.mjs examples/open-menu.mjs examples/compare-trips.mjs \
  examples/orders.mjs examples/parallel_orders.py \
  examples/edit.agent examples/receipt.agent examples/order.html examples/test_orders.py \
  portable/agent.mjs portable/bridge.mjs
echo "$archive"
