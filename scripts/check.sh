#!/usr/bin/env bash
# Syntax-checks every JS file, validates the manifest, and audits for network-capable code.
set -euo pipefail
cd "$(dirname "$0")/../extension"

python3 -c "import json; json.load(open('manifest.json')); print('manifest.json: valid JSON')"

tmp=$(mktemp -d)
for f in *.js; do
  cp "$f" "$tmp/${f%.js}.mjs"
  node --check "$tmp/${f%.js}.mjs" && echo "$f: syntax ok"
done
rm -rf "$tmp"

echo "--- network audit (expect no matches) ---"
if grep -nE 'fetch\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|importScripts|eval\(|new Function' *.js *.html; then
  echo "FAIL: network-capable or dynamic-code constructs found"; exit 1
fi
echo "none found"

echo "--- hard-coded URLs (expect only these two) ---"
grep -nE "https?://" *.js *.html || true
