#!/usr/bin/env bash
# Builds dist/tokencode-setup.exe. Needs bun, curl, unzip, makensis and mingw-w64.
set -euo pipefail
cd "$(dirname "$0")/.."
LLAMA=b13806
LLAMA_SHA256=cad0fecb890914a5e32cf04291d42978d59bf6d82bf71a3013f842336313378e # change both together
rm -rf dist && mkdir -p dist/llama
bun build --compile --minify --target=bun-windows-x64 src/index.ts --outfile dist/tokencode.exe
window/build.sh
curl -fsSL -o dist/llama.zip "https://github.com/ggml-org/llama.cpp/releases/download/$LLAMA/llama-$LLAMA-bin-win-vulkan-x64.zip"
echo "$LLAMA_SHA256  dist/llama.zip" | sha256sum -c -
unzip -q dist/llama.zip -d dist/llama && rm dist/llama.zip
cp assets/LICENSE-llama.cpp.txt assets/LICENSE-modulator.txt dist/llama/
makensis -V2 "-DVERSION=$(bun -p 'require("./package.json").version')" installer/tokencode.nsi
