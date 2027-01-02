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
- Screen control is run with Notepad, Edge and Firefox on GitHub's Windows machine before each release (`installer/test-screen.ts`).
  Never with a real model on Windows, a game, Premiere Pro, or several screens. Steps are sentences (`src/screen/steps.ts`): Qwen4 planned
  one step at a time with nested objects, and five with sentences. All are understood before the first is done. Firefox lists a page only after
  some seconds, and sometimes puts an empty window in front (`Behind()` in `helper.cs`).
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
  the revision NVIDIA names, made by `.github/workflows/dory-engine.yml` with `installer/dory-vulkan.patch`, and its CUDA part
  from `dory-cuda.yml`. The patch lets Vulkan run `GATED_DELTA_NET` with 64x32 states; without it 35 layers went to the
  processor (71 graph splits per token, 3 with it; a user measured 10 tokens/s on an RTX 4060). Checked with
  `test-backend-ops` on llvmpipe (106 of 106). Dory has 4526 graph nodes per token, so CUDA graphs should matter.
  Once the bundled llama.cpp supports `dory2`, `serverFor()` stops using this and it can go. Two passes instead of the file's
  four (`DORY_LOOPS`). One pass is no gain: by NVIDIA's numbers it writes about half as many tokens again.
- llama.cpp keeps 1 GB of the card free and moves layers to the processor for it, so `chooseContext` leaves that room (`SPARED`)
  for models that can be on the card whole, and `usual()` then forces them there.
- `usual()` starts with batches of 4096 when there is room. Larger batches bring the experts over less often: on 8 GB cards 2048 instead of
  512 doubled reading (lowvramlab.com: 725 to 1,500 tokens/s; pepitedata.com: first token after half the time). llama.cpp's own rule
  (`--moe-cache-fit`) takes the largest whose extra buffers are at most half of what is left for the cache, which comes to about the same. `--moe-cache-fit` does nothing next to any `-ot` or
  `-ncmoe`, so `layouts()` times whole alternatives. `draft-mtp` helped one user with an 8 GB card and slowed two others.
  `refit()` adjusts saved settings to what is free: 64 MB past the card's end cost 11-15% writing and 3.5 times reading.
  All of this is from other people's measurements, not from a card here.
- `usual()` puts every layer of a mixture of experts on an NVIDIA card, keeps as many experts as can be locked in memory, and
  makes the rest of the card one cache. Replaying the experts Qwen4 IQ1_S picked (code, prose): 10 MB to copy per token, 47 MB with
  the fixed 1536 MiB of 0.10. llama.cpp looks up experts on the card itself only if all of them in memory are locked and a pass
  has at most 8 tokens; Windows lets a card lock half of the memory, hence `lockable()`. Memory on the card was measured with
  the real server and an RPC device in place of a card (`besides()`); `llama-fit-params` counts too much for large batches.
  CUDA's own share is a guess of 0.5 GiB until `learn()` has seen the card with the model loaded (`layout.card`).
  Nobody has timed any of this on a card yet.
- `wide()`: a user got 16k context with 3 GB of the card still free, because short memory used to shrink it. Now only the card counts.
  With too little memory to lock the experts there is a second cache (`--moe-cache-host-mib`) and the rest is read from disk.
- Qwen4 scores its whole context for every token it reads, so its working memory grows with batch x context. Up to 0.17 `working()` counted
  2268 MiB for 4096 at 128k, and so never used it there. That was measured with an RPC device, which has no "Flash Attention over K/V
  rows" and falls back to a mask over the whole context. An NVIDIA card has it. Measured again with an RPC client changed to say yes to
  GGML_OP_CUSTOM and to count K and V in 16 bits, as ggml-cuda does (MiB on the card, then in normal memory): at 128k 453/98 for 512,
  634/194 for 1024, 979/386 for 2048, 1382/771 for 4096, 2764/1540 for 8192; 2048 at 32k 499, 64k 659, 240k 1569; 4096 at 32k 934,
  64k 998, 240k 2054. While it writes, llama.cpp keeps experts there, but only for a few layers, so `usual()` takes smaller batches
  before that becomes most of the cache.
- Reading (`time()`): up to 0.11.0 it was timed with 1,900 tokens right after loading, when the memory is locked or read from disk for
  the first time, so those numbers are too low. `Speed.long` is timed with about 9,000 tokens once warm. A batch costs about half a second
  for bringing in the experts plus the tokens themselves (from 725 and 1,500 tokens/s with 512 and 2048, lowvramlab.com), hence
  4096, and the trial with 8192 (`larger()` doubles for as long as `readsFaster`). Nobody timed it on a card here. Looked at and found
  in order for slow reading: where the server cuts a prompt (one pass of experts per batch, and one of 4 tokens), the second cache in
  memory (large batches never push experts out of it), and the 10.7 GB table of word groups (16 rows per token, fetched ahead at once).
- A user saw a whole chat of 17,876 tokens read again at the next message (0.12.0): the repo map near the top was rewritten after every
  turn that changed a file. Never change anything in front of the conversation; `test/agent.test.ts` compares whole requests.
- At the first load `tryHelper()` also times `--moe-cache-cpu-share 0.75` (43 tokens/s instead of 29 on someone's RTX 4060 laptop with
  Q4, see `sharing()`) and `ngram-mod` next to the helper. In a real session Qwen4 took 467 tokens of its second step from 17 guesses of
  earlier text. Raise `TRIED` when something new should be timed for everybody.
- Thinking (`src/thinking.ts`): the levels come from `chat_template_caps` in `/props`. Qwen4's template refuses an effort together with
  `enable_thinking: false`. Other engines do not say what they can, so there is no menu with them.
- `maxSteps` (24) used to end every task, and a user's friend lost a build at step 24. Now it counts steps in a row without a new state of any file
  (`seen` in `runTurn`), up to ten times as many in all, three times when the model controls the screen. Then one more request with tools switched off
  sums up, and so it does after three identical calls.
- Persistent mode (`src/persistent.ts`, `src/versions.ts`), tried with the real Qwen4 IQ1_S: a playable breakout game after round 1, without a card. `persist()` knows nothing of the page and is tested with made-up rounds. The goal
  and what was done stand in every round's message, as shortening drops old rounds. `AREAS` take turns, or a small model polishes one corner.
- The Swarm button is always there. `cfg.seats.why` says why it is greyed out, and `whyAlone()` tries other contexts with `place()` before it blames
  the model. The row under the message box shortens names one after the other (`shorten()` in `gui.html`, the `less` loop in `main.cpp`): keep both alike.
- Swarm (`src/swarm.ts`): `-np N --kv-unified` shares one context, and llama.cpp b13806 copies the start of a prompt from another agent instead
  of reading it again, so `partText()` begins with the same words for all. Each agent is an `Agent` with its own `ContextManager`; `owners()`
  decides who may write a file, but shell commands are not held back. Checked with a real 1.5B model on a processor: three agents at once, and
  the later ones read 182 and 87 of their 1,053 tokens. The engine refuses `maxLength` above 2000 in a schema. That model put all
  files into one part (hence the split by file in `readPlan()`) and described a made-up tool instead of writing (hence `NOTHING`).
  Dory 4B built a clock page with two agents twice (18 and 21 minutes without a card). First no one loaded `clock.js`, then it was loaded as a
  plain script although it used `export`, and nobody called it. Its repair used a default import that
  did not exist. `looseEnds()` finds all four, and told so, Dory fixed the page (checked in a browser). In the second run the main agent wrote its
  tool calls as plain JSON, so nothing ran: `bareCalls()` runs them if the reply holds nothing else. Its engine does not
  copy the shared start, so every agent reads about 3,300 tokens itself. Never run on a card, so nobody knows yet how many agents pay off.
- A user's Dory agent "wrote none of its files". Now `shown()` saves code from its reply, `must` makes the next reply a call of `edit_file`
  (`tool_choice` with a name; if an engine refuses it, without), then a new agent tries, and the rest goes to the last step. Tested with made-up agents only.
- Agents that are done help (`next()`, `help()` and `check()` in `work()`): half of what the busiest agent has not begun, or all that one which ended left
  behind, then a check of a finished part. A lent file belongs to whoever writes it first (`owners()`), as the other may be writing it at that
  moment. The slower agent hears of it after its next tool call (`news` in `ToolContext`). `broken()` lets Bun parse scripts; a check
  after which a file has new errors or lost 40% of its text is put back. Helpers go on in their own conversation, so nothing is read again.
- Trying again (asked for by the user): a step during which the engine fails (no answer, HTTP 5xx, broken off) is repeated up to three times after 1, 4 and
  10 s (`waits` in `agent.ts`), as nothing of it is in the conversation yet. Before that `restart()` in `gui.ts` starts an engine that ended.
  Waiting for a model that loads is not counted. HTTP 4xx is never repeated. In a swarm a new agent takes over from one that failed, and a plan that
  cannot be parsed is asked for once more.
- A demanded call (`must`): llama.cpp allows text before the call and no end without one. The real Qwen2.5 Coder 1.5B wrote the call as fenced JSON,
  then empty lines up to the limit, so the loop watch threw all of it away. Now eight empty lines end such a reply, and `bareCalls(…, true)` takes the
  call out of its fence. Without `must`, fenced JSON stays an answer.
- What that model wrote when it "wrote none of its files" (recorded): all four files, complete, as `<tools>` lines or as a made-up `write_file`, with
  `old_string: ""` for a new file, all fields filled in at once, or `src/clock.js` for `clock.js`. `shown()` now takes those for an agent's own missing
  files (`looseCalls()`), and `meant()` in `edit.ts` ignores fields that were only filled in because they exist. Look at what a model wrote before
  blaming it.
- Swarm speed with Dory 4B on the RTX 4060 (user, 6 agents): all quick at once, reading 800 to 1,200 tokens/s. One alone writes 50 to 60,
  as Dory goes through its layers twice per token and waits for the card's memory; several share that reading.
- Shortening (`maybeCompact`): everything that stays is read again. A simulated session of 2 million tokens at 128k read 4.9 million again when it
  went down to 55%, and 1.7 million with 35%. Below 48k the last four steps leave no choice.
- Web search (`src/web.ts`): Parallel first, then Exa, both as MCP servers without a key. Real Qwen4 (IQ1_S, level high) searched by itself
  for an essay, and for the newest three.js, whose version it then used. Bing's RSS gave useless results for technical questions.
- llama.cpp b13895 (2 January 2027) was compared with b13806 and left out. Its quicker sorting of experts (pull request 36189) is not on the
  path that RTX 20 to 40 cards take for 2-bit experts (`ggml_cuda_should_use_mmq`). Graphs kept per batch size (31156) changed nothing either, as the helper
  nearly always guesses three tokens: 91 graphs reused with both, the same text, 7.0 and 7.1 tokens/s on a processor.
- Replies (`src/reply.ts`): a user's Dory with thinking off thought aloud in its reply, ended it with `</think>`, and went on with tools. In a task, text
  is sent as thinking while it is written, and `takeBack()` moves it into the reply when no tool call follows. The conversation keeps the
  text as it was written, or the engine would read it again. `circling()` counts words like "actually" and "let me": 12 in the last 2,000 letters.
- `src/recall.ts` saves and loads the engine's state of a chat (`--slot-save-path`). Checked with the real Qwen4, its helper and another
  context size: 724 tokens, 0.2 s each way, the next answer right. llama.cpp does not check that it is the same model file, so the
  name holds a hash of it. Qwen4 saves 63 MB at each checkpoint, up to 32 by default (2 GB), hence `--ctx-checkpoints 6`.
- Whole files are sent without line numbers: with Qwen4's tokenizer `N | ` made five source files of this project 36% longer. Ranges keep them.
- llama.cpp pull request 33946 ("layer-wise prefill") brought the experts in once per large batch, also for Qwen4. It was closed in December
  2026 without a merge. b13915 has a quicker TOP_K (36394): 1 to 3% more reading on a card that holds all of Qwen4, so less here. Not worth 780 MB.
- Strata looked at again (2 January 2027). New since December: its offshoot PolyStrata names 16 GB of memory as the floor for UD-IQ2_XS (an estimate)
  and reports 64 tokens/s writing, 1,110 reading and 8.8 GiB of memory on an RTX 5060 laptop with 32 GB. On an RTX 5070 laptop with the same file,
  tuned llama.cpp wrote 76 and Strata 95 (pepitedata.com). RTX 4060 laptops with 32 and 64 GB: 1,900 to 2,400 reading, but 17 to 25 GiB of memory with larger
  files. Nobody reported 16 GB with an 8 GB card. MIT license. The owner has tried it on the target PC: the same speed as llama.cpp. So it is not built in.
- "47% better at coding" (a video about Modulator, PathGuided): Qwen4 at full precision finished 38% of 28 jobs, 56% with checks and a review by the same
  model in a fresh session, 50 minutes each. 48 of 51 bugs had passed the project's tests. Taken from it as well: an edit
  that misses its place shows the lines that stand there (`aimed()`).
- The owner asked for our own version of it (0.19, `NOTICE`). `src/gates.ts` decides whether "done" is true, `open()` in `runTurn` asks it, `src/review.ts` is
  the look in a fresh chat (extra high once, ultra twice). Rules that hold: a gate speaks only when something is wrong, each only a few times, and a task never
  ends in an endless hold (`Gates.open` tells the user what is left). tokencode repeats a command by itself only if the model ran exactly it before and
  `checkIn()` knows it as a check. What was wrong before the task is not held against it (`looseEnds()` is compared with the state before).
  A swarm's agent answers only for its own files.
- The look: `aside()` in `recall.ts` saves the chat's state, lets the second chat run and loads it again, as there is one slot. If a long chat cannot be saved there is
  no look. Findings that name a file or line which does not exist are dropped, and the first chat is told to check each. Whoever looks gets read tools and the shell, and files that its commands changed are put back.
- `research/interventions` in Modulator's repository holds 479 small trials, most with 30 tasks per variant and three cheap models (low effort). Built in, as they need no
  model and won clearly: the lines an edit missed (12 to 29 tasks), the functions around several matches (12 to 25), names like the one searched for (22 to 28),
  where a missing file is, each cause of failure shown (17 to 26), rare compiler errors before the many that follow from them (13 to 28), what changed since a check passed, who still uses a changed function (5 to 20) or a field it no longer
  returns (12 to 22), unseen methods of the same file that use the same fields (9 to 23), tests that use the change and have not run (22 to 27). Left out: refusing weakened tests (nothing found in 1,007 patches),
  requirement lists before or after the work (29 without, 27 with), a call to step back when stuck (helps one model, hurts two), less thinking until the
  first edit (Qwen4 would read its chat again at each change of level).
- Trial with the real Qwen4 (IQ1_S, level low, no card), 0.18.2 against an early state of 0.19 with the gates only: two jobs of 9 and 14 hidden checks, the same number
  passed (9 and 13), 10 to 20% more time. No gate had to speak. The owner stopped it there, so the hints after edits, the look at extra high and harder jobs are untested with a real model.
- Where the time goes (two recorded jobs, level low): at the owner's speeds writing takes six times as long as reading, and only a quarter of what Qwen4 wrote ended up in files.
  So `routine()` limits thinking to 600 tokens after a step that went well, and to 300 after a passed check. Only the limit, never the effort: in Modulator's repeat run a lower effort
  led to more steps, and with Qwen4 it would change the top of the chat. Recorded at level high, its first two steps held hardly any thinking (30 and 488 letters), so this may save little.
  Counted with its tokenizer, 27 to 34% of what it wrote was in files at the end; the rest was not taken apart. The owner wanted the release first.
- `src/callers.ts` goes by text. Checked against the TypeScript compiler by giving each of 244 exported functions of this project one more argument: 1,021 of its 1,024 places
  in other files found, 11 wrong ones. Over the last 25 commits it never spoke, rightly. When unsure it stays silent.
- `src/unseen.ts` knows what the model has seen from the chat itself, by pairs of lines, as `this.size = 0;` alone stands in every constructor. `src/tests.ts` follows imports
  and stays silent for a command that names no test file, which may run them all.
- Output of commands: until 0.18.2 stderr was cut to 4,000 letters before anything else, and `bun test` prints everything there. Now up to 400,000 letters of each stream
  are shortened by cause, and what one leaves free the other may use. Of 525 real tsc errors of 44 kinds, the model saw 14 kinds before and 40 now. A pattern that looked for `\r` was
  quadratic: one line of 400,000 letters hung it.
- `npm test | tail -40` (Qwen4 writes that) ends with the exit code of `tail`. The model is told when the check behind the pipe failed.
- `search_code` with ripgrep used to print whole paths on every line, and refused `path: "."`. Look at real tool results now and then, not only at tests.
- Seen with the 1.5B coding model: its whole reply was an `edit_file` call in a fence, so nothing ran and the task ended. `SHOWN` now asks for the call.
- Files with Windows line endings: until 0.18.1 every edit over several lines failed in them, as models write `\n` alone. `edit_file` now works without
  the `\r` and puts them back, and `read_file` leaves them out.
- Reading less: `read_file` shows a file of more than 24,000 letters by its beginning and its declarations, unless a range is asked for, and a
  result that stands in the chat word for word already is replaced by a pointer to it (`addToolResults`). The prompt says to find the place first
  and read the lines around it. Tool descriptions leave out what the names say already (770 letters less at the start of every chat). The real Qwen4 (IQ1_S, level low), asked to fix
  one comparison at line 1004 of a 58,000 letter file, searched, read only the lines around it, fixed it and ran the test: 4,200 tokens read in all.
- "Add project doesn't work" (0.16): the dialog came from a PowerShell that the server started and waited for. On an empty test machine it took
  1 to 4 seconds to show, without a sign, while nothing else answered. The window opens Windows' own dialog itself now (`addFolder`).
- A context chosen by hand is `wish` in model-settings.json. `place()` decides, `weigh()` says what a size would mean. Its
  slowdown comes from `fetching()`, a curve through replayed expert choices, not from a card. That answers suffer beyond about
  100k comes from published studies of other models (trychroma.com/research/context-rot); nobody tested it for Qwen4.
- Push nothing that changes `.github/workflows` while a release runs: GitHub then refuses the release (403), as the released
  commit has other workflow files than `main`. That happened to the first try of 0.11.0.
- Helper model (`src/helper.ts`, DFlash2): the file must have the label `dflash.target_feature_tap`, most on Hugging Face do not
  (code: 2.5 tokens per step without, 3.1 with). Measured with the real 2-bit Qwen4 on a processor, where only the count
  says something, not the speed. `--spec-type` given twice adds up in llama.cpp, so `rounds()` replaces the value.
  `--spec-draft-n-ubatch 64` keeps b13806 from giving the helper working memory for a whole batch.
- Plain writing: Dory 4B opened `basket.ts` to write a story about a dragon. `src/talk.ts` recognises writing and small talk, and
  such a message gets a note and `tool_choice: "none"`. The tools are still sent, or the server would read everything again.
  When in doubt it is project work. General questions are covered by the system prompt alone. Both checked with Dory 4B.
- The CUDA part of the Dory engine was never run: it has every function and library it asks for except the driver. `race()` times
  it against Vulkan on the user's card at the first load, as nobody knows which is quicker there.
- A user measured 50 tokens/s with Dory 4B on an RTX 4060 with 0.9.4 (10 before).
- Typos: `src/typos.ts` tells the model what a misspelled tool name means. `WORDS` holds the English words that are one slip
  from a name; after adding a name, compare it with a word list again. Dory 4B still took "fabrioc" for an unknown tool with
  only the rule in the prompt.
- Strata was considered as a bundled engine (December 2026 reports: 15-50% quicker on 8 GB cards). Left out: it locks the
  model in memory, and nobody reported it on 16 GB. It still works as the `strata` engine when installed by hand.
- CUDA build of llama.cpp: download and unpacking run on a Windows machine without a card before each release. It has never
  run a model or found a card here. That it is quicker on 8 GB cards comes from other people's reports.
- Start files: the owner's own one shows a `choice` menu, then runs a PowerShell script that opens OpenCode. That script was
  not available; a made-up chain like it runs on GitHub's Windows machine before each release.
- Pictures and video (`src/studio.ts`): `sd-server` runs as the one active server, so loading a chat model ends it. AVI holds
  JPEG frames, which the page and the window read themselves. Run here with the real models and no card: a 384x384 picture, a change to it, and a fox in
  832x480 with the tiny decoder (`taew2_2`). The same recipe at 256x160 gives only coloured noise, so `wish()` always asks for
  the full size. Decoding a clip without tiles took all 15 GB of memory.
  Never run on a graphics card; the engines only start on GitHub's Windows machine (`installer/test-studio.ts`).
- 3D (`src/studio.ts`, `src/view3d.ts`): `trellis-cli` runs once per model, as `trellis-server` answers every website (CORS) and cannot stop
  a job. **The real program never made a model, here or on Windows**: 0.9.1 was only started on Linux with `--help`. The options and progress lines
  the app uses were compared with the source of 0.9.1, and the tests use a script that prints them. Memory on 8 GB cards and the time are unknown. The server draws GLB files itself, so page and window share that.
- `make_media` (`src/tools/media.ts`): `produce()` in `gui.ts` stops the chat engine, makes the thing and loads the engine again with its saved state.
  Tried with a made-up chat engine and a made-up 3D program. The tool list stands before every chat, so `offer()` only changes it when a model is loaded.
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
