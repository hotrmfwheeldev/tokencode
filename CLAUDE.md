# tokencode: handoff notes

Called forge until December 2026. `adoptOldFolders` moves the old settings folders on first start.
Logo sources: `assets/*.svg`. `tokencode.ico` is made from `icon.svg`; the page has its own copy (`#logo` and the tab icon).

Local coding agent (Bun + TypeScript) for llama.cpp and other OpenAI-compatible engines, with a
terminal UI and a browser UI (`--gui`). Target machine: 8 GB VRAM, 16 GB RAM, Qwen4-35B-A3B,
2-bit quant (the owner believes). Goal: the most completed coding work per minute.

## Commands
    bun install
    bun test              # set TOKENCODE_HOME to a temp dir, or some tests write to ~/.tokencode
    bun x tsc --noEmit
    bun run selftest
    installer/build.sh    # dist/tokencode-setup.exe; needs bash, curl, unzip, makensis

To release: raise `version` in `package.json` and push to `main`. The workflow publishes it, and installed copies update.

See README.md for features.

## Never verified
- The app window (`window/`) is started, typed in, photographed and measured on GitHub's Windows machine before each
  release (`installer/test-window.ts`). Not tested: first start with the folder picker, an update while it is open,
  screens with other scaling than 100%, pasting and dropping images.
- Windows: `installer/test.ps1` runs on a GitHub Windows machine before each release (install over an old version, start the
  page, grade, uninstall). Not tested there (folder picker, taskkill,
  Git Bash/cmd quoting, bundled Vulkan llama.cpp b13806, shutdown on console close).
- Real model: two small tasks only (Inkling 2 Mini and Qwen4 35B, UD-IQ1_S, llama.cpp b13806, Linux, no graphics card;
  Qwen4 added a parameter and a test in 5 steps). Never a task with Muse Glimmer, a graphics card, Atomic Chat or Strata.
- Image input to a vision model was tested with a mock only.
- Screen control: capture, focus, clicks and typing were tested in Wine only. Listing controls (UI
  Automation) and starting apps from the Start menu are compile-checked only, as is building with csc.exe.
- `rough_cut` timelines have not been imported into Premiere Pro or Resolve.
- Model browser: graphics card detection (`llama-server --list-devices`) has not run on a PC with a card. Speed
  estimates are rough: 9 tokens/s estimated, 2 measured on a 4-core cloud machine. Memory estimates matched
  llama-fit-params within 3 MB for that model.
- Basalt: setup, self-check, configs and its server in mock mode were run on Linux without a card. Never with a
  model, a card or on Windows. Which file fits comes from its guides, not from a measurement.
- Optimizer: run with a real 1.5B model on Linux without a card (edits 21 → 88 tokens/s). Never with a graphics card,
  so `--moe-cache-fit` has never done anything here. Qwen4 UD-IQ1_S accepts every setting tried (9.9 → 13.0 tokens/s with
  `draft-mtp`, no card); free graphics memory has only been read from sample output.
- The loop guard (`inference/loops.ts`) is tested with made-up text, never with a real model that got stuck.
- Dory 2.0 (`dory2`) is in no llama.cpp release (pull request 32766, checked 1 January 2027). `src/dory.ts` fetches a build of
  the revision NVIDIA names, made by `.github/workflows/dory-engine.yml`, which answers a question with the real file on
  Windows before it is published. Once the bundled llama.cpp supports `dory2`, `serverFor()` stops using it and it can go.
  Two passes instead of the file's four (`DORY_LOOPS`). Never run on a graphics card.
- Strata was considered as a bundled engine (December 2026 reports: 15-50% quicker on 8 GB cards). Left out: it locks the
  model in memory, and nobody reported it on 16 GB. It still works as the `strata` engine when installed by hand.
- CUDA build of llama.cpp: download and unpacking run on a Windows machine without a card before each release. It has never
  run a model or found a card here. That it is quicker on 8 GB cards comes from other people's reports.
- Start files: the owner's own one shows a `choice` menu, then runs a PowerShell script that opens OpenCode. That script was
  not available; a made-up chain like it runs on GitHub's Windows machine before each release.
- Benchmark: run with scripted models only, never a real one.
- Updates: download and checksum tested with the real v0.2.1 release, install and reopen in Wine. Never on Windows.
- No speed or success-rate comparison with OpenCode.

## Next, in order
1. Run it on the real PC with one small task; fix what breaks.
2. Settings screen for launch commands, model folders and context size.
3. Per-project `.tokencode.json` and job lists when switching projects.

## Keep
- A project's config must not set endpoint, apiKey, shell, approval, verify, engines or model paths.
- File tools stay inside the project, symlinks included.
- Screen control stays off by default, works only with a local model, and never touches tokencode's own page
  (`helper.cs` and `gui.html` share the title "tokencode control").
- The update source is fixed in `package.json` at build time; no config may change it.
- Closing programs: only known launchers and helpers are ended by force, everything else may refuse. Nothing is closed
  before the user has pressed the button once.
- Start files that were found are only listed. They run when the user chooses them, or a model they were used for.
- Destructive commands ask first. It is a pattern check, not a sandbox.
