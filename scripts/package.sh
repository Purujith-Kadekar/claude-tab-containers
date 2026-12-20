#!/usr/bin/env bash
# Builds dist/claude-tab-containers-<version>.zip containing only the extension folder contents.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
ver=$(python3 -c "import json;print(json.load(open('$root/extension/manifest.json'))['version'])")
mkdir -p "$root/dist"
out="$root/dist/claude-tab-containers-$ver.zip"
rm -f "$out"
(cd "$root/extension" && zip -qr "$out" .)
echo "Built $out"
