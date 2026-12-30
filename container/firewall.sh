#!/bin/sh
set -eu

SCRIPT_PATH="/usr/local/lib/hi0/firewall.py"
if [ ! -f "$SCRIPT_PATH" ]; then
  SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
  SCRIPT_PATH="${SCRIPT_DIR}/firewall.py"
fi

cd /
exec python3 -I "$SCRIPT_PATH" "$@"
