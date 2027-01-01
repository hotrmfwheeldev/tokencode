#!/usr/bin/env bash
# Builds dist/tokencode-window.exe. Needs curl, unzip and mingw-w64.
set -euo pipefail
cd "$(dirname "$0")/.."
t=$(mktemp -d)
curl -fsSL -o "$t/webview.tgz" https://github.com/webview/webview/archive/refs/tags/0.12.0.tar.gz
curl -fsSL -o "$t/webview2.zip" https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.4402.50/microsoft.web.webview2.1.0.4402.50.nupkg
sha256sum -c - <<SUMS
e2c8d0bed3fcd13e624074448b7d3b1d0b0d03546a15839f17ee0013f2cba1db  $t/webview.tgz
ce932a5fc2e49a050839434eec3d31f8ff0b7cb8e2ffcc79cb541b256f4b1f2b  $t/webview2.zip
SUMS
tar -xzf "$t/webview.tgz" -C "$t"
unzip -q "$t/webview2.zip" 'build/native/include/*' -d "$t/wv2"
mkdir -p dist
x86_64-w64-mingw32-windres installer/window.rc -I installer -O coff -o "$t/window.o"
x86_64-w64-mingw32-g++ -std=c++17 -O2 -s -static -mwindows -I "$t/webview-0.12.0/core/include" -I "$t/webview-0.12.0/compatibility/mingw/include" -I "$t/wv2/build/native/include" \
  installer/window.cpp "$t/window.o" -o dist/tokencode-window.exe -ladvapi32 -lole32 -lshell32 -lshlwapi -luser32 -lversion -lcomctl32 -ldwmapi
