# tokencode — architecture notes

This document explains how the engine is put together and **why** each
decision serves the goal: more completed coding work per minute on local
hardware where generation is fast but round-trips, tool latency and context
churn dominate.

## 1. Design constraints

- Runtime: Bun (fast startup, native TS, `Bun.serve`/`node:` APIs, zero-dep
  stdlib). No runtime npm dependencies at all — the only installed packages
  are TypeScript and type definitions for development.
- Inference: any OpenAI-compatible chat-completions endpoint; primary target
  is llama.cpp's `llama-server` with prompt caching (`cache_prompt`).
- Hardware: 8 GB VRAM / 16 GB RAM → context budget defaults to 16k tokens,
  and every token of prompt matters.
- Correctness first: parallelism is applied only where proven safe.

## 2. Module graph (one direction, no cycles)

```
index.ts ──▶ agent.ts ──▶ inference/client.ts ──▶ inference/sse.ts
   │            │               └── inference/toolparse.ts
   │            ├──▶ scheduler.ts ──▶ tools/* (registry + dispatch)
   │            │                      jobs.ts · locks.ts
   │            ├──▶ context.ts (compaction)
   │            ├──▶ repo.ts · prompt.ts
   │            └──▶ metrics.ts · log.ts
   └──▶ ui.ts · commands.ts · config.ts
```

Shared types live in `src/types.ts`, which imports nothing.

## 3. The throughput core: scheduler waves

The single biggest lever is **executing many tool calls per model response**.
When the model emits a batch of tool calls (the system prompt demands it),
`scheduler.ts` classifies every call and arranges execution into waves:

- **Wave A** — file reads, file writes, and shells explicitly marked
  `independent`. Calls touching **different paths** run concurrently (worker
  pool, `toolConcurrency` default 8). Calls touching the **same path** chain
  FIFO in the model's emission order, so output is deterministic.
- **Wave B** — remaining shells (foreground and background). They start only
  after every Wave-A file operation lands, because shells almost always
  consume the files that were just edited (`cat src/x.ts` must observe the
  edit).
- **Wave C** — `check_job` calls referencing a job spawned *in this same
  batch*; they run after Wave B so they observe the freshly started job.

A malformed-arguments call becomes an immediate error result and never blocks
siblings. Results are returned in the model's original call order so the API
conversation stays valid. Cancellation converts not-yet-started calls into
`"cancelled"` results.

Per-path ordering uses promise chains keyed by path (not global locks), so
`read a.ts + read b.ts + edit b.ts + shell` = 3-way parallel Wave A + Wave B.

## 4. Context management & KV-cache discipline

llama.cpp reuses the KV cache for the longest matching prompt prefix. tokencode
therefore keeps the prompt shaped as:

```
[system prompt — compile-time constant, byte-identical]
[env message — repo map + date; fixed for the whole chat, and saved with it]
[history — append-only between compactions]
```

- The system prompt contains **no timestamps or dynamic values**.
- When files change, the repo map is not rewritten: everything behind it would be read again (up to 0.12.1 that happened after every
  turn with an edit). `ContextManager.describe` adds a note with what is new; only compaction puts in a fresh map.
- Compaction triggers at `compactTrigger × maxContextTokens` (between steps, after a reply and before a new message; counted
  as the engine counts, see `ContextManager.measured`) and works in
  passes: (1) stub old tool results in place (`[compacted] read_file → 3000
  chars · first line…`), truncate old assistant narration; (2) if still over
  target, drop whole oldest turn-groups. It **never** breaks a
  `tool_call → tool_result` pair (id pairing is checked by tests), never
  drops the pinned first user message (the original task) and never the
  current turn.
- Tool outputs are already capped at capture time (shell head+tail, search
  result caps, read line caps), so compaction mostly has small volumes to
  move.

Token counts use a chars/3.5 estimator locally; when the server returns
`usage`, the real `prompt_tokens` replaces the estimate in metrics.

## 5. Inference client

- Streaming SSE parsed line-by-line (handles CRLF, `[DONE]`, per-chunk JSON
  errors counted but non-fatal).
- Tool calls assembled by index across deltas — arguments arrive as many
  fragments and are concatenated before a single `JSON.parse` (per call) at
  execution time.
- **Fallback protocol**: if the response has no structured tool calls but the
  content contains `<tool_call>{...}</tool_call>` blocks (Hermes/Qwen text
  format) or a bare `{name, arguments}` JSON object, they are parsed, the
  blocks stripped from the visible content, and the calls executed. The
  system prompt teaches the format only when `fallbackToolParse` is on.
- `reasoning_content` deltas and inline `<think>…</think>` tags (including
  tags split across chunks) are routed out of the answer stream.
- Retries: only when **zero tokens** have been generated (connect errors,
  408/429/5xx), max `maxRetries`, exponential-ish backoff. After the first
  token, retrying would duplicate generation, so it never happens.
- Timeouts: whole-request limit plus a 90 s idle-stream watchdog; aborts
  normalize to `InferError("aborted")` so the agent loop can treat user
  cancellation and network failure differently.

## 6. Tool implementation notes

- `read_file`: `cat -n`-style output, range reads, `paths:[...]` bulk mode
  (≤20 files per call), binary detection via NUL-byte scan, "use offset N to
  continue" hints instead of silent truncation.
- `edit_file`: three modes (exact replace / line range / rewrite). The tool
  computes the expected post-edit content **in memory**, writes it, re-reads
  the file and compares; on mismatch it restores the original bytes and
  reports failure. Multi-occurrence `old_string` fails with the count and
  first line number; a whitespace-only mismatch produces a hint pointing at
  the matching line.
- Undo (`undo.ts`): `edit_file` reports a file's raw bytes before its first
  write in a task; the agent re-reads those files when the task ends. Undo
  restores a file only if it still matches that end state, so later changes by
  the user are never overwritten, and adds a note so the model re-reads it.
- Screen control (`src/screen/`): `helper.cs` does the Windows work (capture,
  UI Automation, input) and is compiled on first use with the .NET Framework
  `csc.exe`, so it must stay C# 5. `driver.ts` talks to it in JSON lines.
  `index.ts` holds the tools and `judge()`, which decides what needs approval.
  `screen_do` takes a list of steps and returns the new screen, saving a model
  request per action. Waiting is done by comparing small captures until the
  picture is still. The context keeps only the newest picture.
- Model browser: `gguf.ts` reads only the header of a remote GGUF (HTTP range). Tensor offsets give sizes, so
  new quantisation types need no table. `hub.ts` lists files, scores each variant (`rate`: quality from bits per
  weight, speed from how much fits the graphics card, context), and downloads. Sizes other than the sampled ones
  are scaled from one header; the winner's own header is always read. Sliding, recurrent and looped layers are
  counted separately, which changes the answer by several times for current models. After a download
  `llama-fit-params` measures the real context memory. Layers are placed by llama.cpp's own fitting, so
  `launchArgs` must not pass `-ngl`, `-ot` or `-ncmoe`. Model support is checked by looking for the architecture
  name inside the llama.cpp library.
- Fitting (`tune.ts`): `selectModel` stops the old server first, because its memory must count as free, then `fit()` picks
  the context from `freeNow()`. `optimize()` is a greedy search; the winner and the standard settings are timed again at
  the end, since a warm laptop or another program changes timings. Prompts go to `/completion` with `ignore_eos`, so
  every trial writes the same number of tokens.
- Engines for llama.cpp files (`cuda.ts`): the installer has the Vulkan build. `install()` fetches the CUDA build of the
  same version and marks it ready only after `--list-devices` shows the card. `findLlamaServer` prefers it to the
  bundled one, never to one the user chose. `optimize()` compares both and saves which builds it compared;
  `settled()` ignores settings found without the build that is used now. When raising the llama.cpp version, change
  `CUDA_VERSION` and `PARTS` together with `installer/build.sh`. `usual()` holds the settings used before optimizing. `locked()` works out how
  many layers fit in the memory a card may use (half of it on Windows), because llama.cpp looks up experts on the card
  only when they are locked; `safe()` drops that at load time when too little memory is free. Raise `TRIALS` after
  adding trials, so that models are offered again.
- Closing programs (`boost.ts`): `pick()` decides what may be offered and is the only gate; `close()` runs it again right
  before acting. Add to `LAUNCHERS` or `HELPERS` only what can be ended without losing anything.
- Hardware (`hardware.ts`): `judge()` turns raw facts into usable memory and an engine, and is where to add a new
  kind of computer. `nvidia-smi` gives the driver and compute capability (12.0 is RTX 50); `llama-server
  --list-devices` covers other makers. Built-in graphics add no memory; Apple and similar chips share one pool.
- Basalt (`basalt.ts`): `PACKS` holds sizes from Basalt's guides, because its files cannot be read like GGUF. When
  raising `VERSION`, update the checksums and re-read those guides. `setup()` ends with `basalt doctor`, and each
  model's config goes through `basalt config check`. It is the engine named `basalt` on port 8738.
- Benchmark (`bench.ts`): one throwaway agent per task. `grade()` runs the checks in a separate process with
  `BUN_BE_BUN=1`, which makes the compiled program act as Bun. Each task needs a reference solution in
  `test/bench.test.ts`. Changing a task makes old results incomparable.
- App window (`window/`, built by `window/build.sh`): a C++ program on Direct2D and DirectWrite, drawn on the processor.
  It starts `tokencode.exe --app` with `TOKENCODE_WINDOW=1`, reads the server's address from its output and uses the same
  addresses as `gui.html`: change both together. Everything is drawn anew from state at each change; `hit()` makes a place
  clickable. Closing the window closes tokencode's input, which makes it stop. `--connect <address>` shows a server that
  already runs on this computer, also in Wine (start that with a clean environment). `text.h` has its own Markdown.
- Drawing replies (`gui.html`): `settledEnd()` finds the finished blocks, which are drawn once. It must never cut inside
  a list, table or code block, or the result differs from drawing the whole text.
- Activity line: `AgentUI.now()` takes a sentence; `WebUI` passes it on as a `now` event that is not part of the chat.
  Text before the first comma names the activity, and the clock restarts when it changes. Reading progress is
  llama.cpp's `return_progress`.
- Reading ahead (`Agent.warm`): sends the conversation with a dummy message and one token. It helps only while the system
  message, project notes and tools are sent in exactly the same form by `runTurn`. `/send` aborts it; what was read stays.
- Start files (`launchers.ts`): each is an engine of its own. `readLauncher` only needs to be right about llama-server
  being used; a wrong port is corrected by `servers()` after the start, and remembered.
- Updates (`update.ts`): trust rests on the GitHub repository; the installer is not signed. One automatic attempt per
  version, so a failing installer cannot loop. `tokencode.nsi` waits until the old program has closed.
- `search_code`: ripgrep (`-m`, `-g`, `-i`, `-F`, `--max-columns`) with a
  pure-TS walker fallback (3000-file cap); note that `--` is placed after all
  flags so globs/case flags are never mistaken for paths.
- `run_shell`/`check_job`: every command (foreground or background) becomes a
  job in `jobs.ts` with head+tail ring buffers (bounded memory), its own
  process group (`detached: true`) so kills take down children, waitable via
  `check_job {wait_ms}` — one efficient wait instead of N polls. Job
  completion notifications are queued and flushed at UI-safe points.
- All paths pass through `safeResolve`: relative to root, absolute only
  inside root, `..`-escape rejected, and symlink escape rejected via
  `realpath` of the deepest existing ancestor.

## 7. UI

`TerminalUI` pauses the readline prompt while busy, prints streamed deltas
raw, draws a spinner + status line (`6 tool ops · 4/6 done`) with `\r\x1b[2K`
erasing, renders per-op result banners, batch summaries (peak concurrency),
and queues background-job notes until a safe point (never mid-stream).
`Ctrl+C` cancels the running turn; a second press exits. `PlainUI` serves
`-p` print mode and tests.

## 8. Metrics — what is measured where

- **InferenceClient**: ttft (first content/tool/reasoning delta), generation
  ms, output tokens (real `usage` when offered), retries, prompt tokens.
- **Scheduler**: per-op duration and ok/error, batch peak concurrency, batch
  wall time.
- **Metrics**: rolls these into ops/min, tok/s averages, compaction counts,
  per-tool tables for `/stats`; RSS read from `process.memoryUsage()`.
- `scripts/bench.ts --memory` compares a bare `bun -e` RSS baseline against
  the fully-wired idle engine to report the true engine overhead.

## 9. Failure handling inventory

| failure | behavior |
| --- | --- |
| malformed tool args | error result to the model, siblings unaffected |
| unknown tool | error result listing available tools |
| tool crash | caught, reported as failed op, loop continues |
| endpoint down / HTTP error | honest error, no fabricated content; retry only pre-token |
| stream abort (user) | turn marked cancelled, note added for next turn |
| write-verify mismatch | original bytes restored, failure reported |
| path escape | rejected before any I/O |
| background job timeout/kill | status `killed`, partial output preserved |
| repeated identical tool batches | loop guard stops after 3 with an explicit note |
| max steps reached | honest note, turn ends, model/user informed |

## 10. Testing strategy

`test/mock-server.ts` scripts the model: chunk-level control over content,
reasoning, fragmented tool args, multiple parallel calls, HTTP failures,
usage frames and hangs (for abort tests). `test/helpers.ts` wires a full real
engine (all real tools, real scheduler, real job manager) against it on a
temp workspace. 79 tests cover tools, editing, scheduling/parallelism, locks,
jobs, compaction, streaming/assembly/fallback, retries/errors, cancellation
and security. `scripts/selftest.ts` goes one level higher: it spawns the
actual CLI as a subprocess against the standalone mock server and asserts the
task completed and the file exists on disk.
