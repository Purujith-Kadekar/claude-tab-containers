#!/usr/bin/env bash
# Syntax-checks every JS file, validates the manifest, audits for network-capable code, runs tests.
set -euo pipefail
cd "$(dirname "$0")/../extension"

python3 -c "import json; json.load(open('manifest.json')); print('manifest.json: valid JSON')"

tmp=$(mktemp -d)
for f in *.js; do
  cp "$f" "$tmp/${f%.js}.mjs"
  node --check "$tmp/${f%.js}.mjs" && echo "$f: syntax ok"
done
rm -rf "$tmp"

echo "--- network audit ---"
if grep -nE 'XMLHttpRequest|WebSocket|EventSource|sendBeacon|importScripts|eval\(|new Function' *.js *.html; then
  echo "FAIL: network-capable or dynamic-code constructs found"; exit 1
fi
# fetch( is allowed in exactly two files, and both only ever target claude.ai (checked below).
for f in $(grep -lE '\bfetch\(' *.js || true); do
  case "$f" in
    bridge.js|usage-watcher.js) ;;
    *) echo "FAIL: fetch( used in $f"; exit 1 ;;
  esac
done
echo "fetch( only in: bridge.js, usage-watcher.js"

echo "--- hard-coded hosts (expect claude.ai only, plus the purge URL and login URL) ---"
grep -noE "https?://[^/'\"\` ]+" *.js *.html | sort -u || true
bad=$(grep -noE "https?://[^/'\"\` ]+" *.js *.html | grep -vE 'claude\.ai|\$\{c\.domain\}' || true)
if [ -n "$bad" ]; then echo "FAIL: unexpected host:"; echo "$bad"; exit 1; fi
echo "no other hosts"

echo "--- unit tests ---"
node ../scripts/test.mjs
