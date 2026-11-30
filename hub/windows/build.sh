#!/usr/bin/env bash
# Builds innventure-hub-windows-<version>.zip: signed Node.js for Windows, the hub, and the
# install scripts. Refuses to build if node.exe is not validly signed by the OpenJS Foundation.
set -euo pipefail
NODE_VERSION="${NODE_VERSION:-24.22.3}"
HERE="$(cd "$(dirname "$0")" && pwd)"
VERSION="$(node -p "require('$HERE/../../package.json').version")"
WORK="$(mktemp -d)"
OUT="$(realpath -m "${OUT:-$HERE/dist}")"
trap 'rm -rf "$WORK"' EXIT

( cd "$WORK" && npm pack --silent "node-win-x64@$NODE_VERSION" >/dev/null && tar xzf "node-win-x64-$NODE_VERSION.tgz" )
python3 "$HERE/verify-authenticode.py" "$WORK/package/bin/node.exe" "OpenJS Foundation"

PKG="$WORK/innventure-hub-windows"
mkdir -p "$PKG"
cp "$WORK/package/bin/node.exe" "$HERE/../hub.mjs" "$HERE/../cli.mjs" "$HERE/install.ps1" "$HERE/uninstall.ps1" "$HERE/README.txt" "$PKG/"
( cd "$PKG" && sha256sum node.exe hub.mjs cli.mjs > SHA256SUMS.txt )
# Windows line endings for the files people open in Notepad or run in PowerShell.
for f in install.ps1 uninstall.ps1 README.txt; do sed -i 's/\r\?$/\r/' "$PKG/$f"; done
mkdir -p "$OUT"
ZIP="$OUT/innventure-hub-windows-$VERSION.zip"
rm -f "$ZIP"
( cd "$WORK" && zip -qr -9 "$ZIP" innventure-hub-windows )
sha256sum "$ZIP" | tee "$ZIP.sha256"
