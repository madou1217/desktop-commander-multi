#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
VERSION=$(python3 -c "import json;print(json.load(open('$ROOT/plugin.json'))['version'])")
OUT="$ROOT/dist/desktop-commander-multi-$VERSION.aih-plugin"
mkdir -p "$ROOT/dist"
"${AIH_BIN:-aih}" plugin pack "$ROOT" "$OUT" --json
shasum -a 256 "$OUT" | awk '{print $1"  "$2}'
