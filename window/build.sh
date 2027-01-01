#!/usr/bin/env bash
# Builds dist/tokencode-window.exe. Needs mingw-w64.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p dist
t=$(mktemp -d)
x86_64-w64-mingw32-windres window/window.rc -I window -O coff -o "$t/window.o"
x86_64-w64-mingw32-g++ -std=c++17 -O2 -Wall -Wno-misleading-indentation -s -static -mwindows window/main.cpp "$t/window.o" -o dist/tokencode-window.exe \
  -ld2d1 -ldwrite -lwindowscodecs -lwinhttp -lws2_32 -lole32 -lshell32 -luser32 -lgdi32 -ladvapi32 -lcomctl32 -lcomdlg32 -lcrypt32 -ldwmapi -luuid
