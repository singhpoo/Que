#!/bin/sh
# Launch the headless shell only. Never fall back to desktop Chrome.
set -eu
shell=${FRAME_HEADLESS_SHELL:?Set FRAME_HEADLESS_SHELL to an absolute chrome-headless-shell path}
case "$shell" in
    */chrome-headless-shell) ;;
    *) echo 'Set FRAME_HEADLESS_SHELL to the headless shell binary' >&2; exit 2 ;;
esac
exec "$shell" --site-per-process --use-mock-keychain "$@"
