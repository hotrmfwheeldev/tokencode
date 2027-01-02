# tokencode

**A high-performance local coding agent engine** — a terminal CLI that turns a
llama.cpp-served model (OpenAI-compatible API) into a working software
engineer that reads your repository, edits code, runs builds and tests, and
verifies its own work.

Built for the setup: **Bun + TypeScript + llama.cpp** on **8 GB VRAM / 16 GB
RAM**, where the model already generates fast and the real bottleneck is
agent orchestration — model round-trips, tool latency and context churn.
tokencode optimizes **completed coding operations per minute**, not tokens/s.

---

## Install

Requires [Bun](https://bun.sh) ≥ 1.1 and (optionally) `ripgrep` for fast search.

```bash
cd tokencode
bun install          # dev deps only (typescript + bun types); zero runtime deps
```

Run from source (no build step needed):

```bash
bun run start                      # interactive session in the current dir
```

Or compile a standalone binary (embeds the Bun runtime):

```bash
bun run compile                    # → dist/tokencode
./dist/tokencode
```

Start your inference server first:

```bash
# llama.cpp example (adjust to your model/hardware)
llama-server -m Qwen4-35B-A3B-Q4_K_M.gguf --port 8080 --ctx-size 16384 -ngl 99 --jinja
```

tokencode defaults to `http://localhost:8080/v1/chat/completions`, model
`Qwen4-35B-A3B`. Point it elsewhere with `--endpoint`, `TOKENCODE_ENDPOINT`, or a
config file (see below).

## Usage

```bash
tokencode                              # interactive session (current dir = workspace)
tokencode --root ~/projects/api       # operate on another directory
tokencode -p "fix the failing test in src/auth.ts"      # one-shot, prints and exits
tokencode -p "add input validation to the signup form" --quiet
tokencode --endpoint http://localhost:9000/v1/chat/completions --model my-model
```

Inside a session:

| key / command | effect |
| --- | --- |
| `Ctrl+C` | cancel the running turn (press again to quit) |
| `Ctrl+D` | quit |
| `/help` | command list |
| `/jobs` | list background jobs |
| `/kill <id\|all>` | terminate background jobs |
| `/map` | repository map + detected project info |
| `/screen on\|off` | let the model see and control your desktop (Windows) |
| `/undo` | take back the last task's file edits |
| `/clear` | reset conversation (system prompt + repo map kept) |
| `/config` | effective configuration (key masked) |
| `/stats` | ttft, tok/s, ops/min, concurrency, compactions, memory |
| `/cancel` | cancel current run |
| `/quit` | exit |

During a turn you see streaming output, live tool banners
(`✓ read_file src/a.ts · 180 lines · 6ms`), batch summaries with peak
concurrency, and background-job notifications.

### Core tools

| tool | notes |
| --- | --- |
| `read_file` | whole files as they are, ranges with line numbers, or `paths:[...]` to bulk-read up to 20 files in ONE call. A file of more than 24,000 letters shows its beginning and what it declares where; the model then reads the lines it needs |
| `edit_file` | exact replace (`old_string`/`new_string`, `replace_all`), line-range replace, full rewrite; verifies every write by re-reading the file and restores the original on mismatch |
| `search_code` | ripgrep when available, TS fallback otherwise; regex, globs, capped results |
| `run_shell` | cwd-validated, output head+tail capture, timeouts, `background:true` jobs |
| `check_job` | list jobs or wait up to `wait_ms` for one — one call instead of N polls |
| `search_web`, `read_page` | look something up on the internet, see [Web search](#web-search) |

The system prompt instructs the model to **batch independent tool calls in a
single response**; the scheduler executes them concurrently.

## Windows: one-click install

Run `tokencode-setup.exe`, then use the desktop shortcut. It asks for a project folder, opens in
its own window and loads an installed model. The window is a native Windows program without web parts. It is drawn on the
processor, so graphics memory stays free for the model. Close the window to stop everything. Screen readers can read only
its text fields so far; `tokencode.exe --gui` gives the same interface as a page for the browser. `tokencode.exe` in the install folder is the terminal version.

Models are found in `~/models`, Downloads, LM Studio, Ollama, Hugging Face and llama.cpp caches, Jan and
Atomic Chat folders. Add others with `"modelDirs": ["D:/models"]`. A llama.cpp Vulkan build is included;
on NVIDIA cards the lightning button adds the CUDA build. Set `"llamaServer"` to use your own. Git for Windows is
recommended so shell commands run in bash. Rebuild the installer with `installer/build.sh`.

## Fewer round-trips

- **Check after edits:** set a test or build command (the **Check after edits** button under the message box, or
  `--verify "npm test"`). tokencode runs it after edits, so the model does not ask for it. It is saved per
  project on your machine; a repository cannot set it.
- **Named files** in your message are attached, so the model need not ask to read them.
- **Test and build output** is trimmed of colour codes, passing lines and repeats.

## Screen control (Windows)

Turn on **Screen** under the message box, or `/screen on` in the terminal. tokencode can then see your
desktop and use the mouse and keyboard in any app: "open Notepad and write…", "open Premiere Pro and
import this". The model writes down all the steps it can foresee as short sentences, such as `open localhost:3000 in firefox`,
`type "blue shoes" into Search`, `hold w for 2 seconds` or `click "+1" 20 times`, and tokencode does them in one go, waiting for
each page or window by itself. So most time goes to the model's thinking. Opening a page, searching it and choosing a result
took 5 seconds in Edge and 13 in Firefox, both started first, on GitHub's Windows machine. This was also checked in Notepad there, not in games or video programs.

- **Local only.** It refuses to run unless the model server is on this computer. Screen pictures are not
  saved. The text of what it did, including names of buttons and windows, is saved with the chat.
- **Off by default**, and off again when tokencode closes. No config file can turn it on.
- **You take over by moving the mouse.** Stop also works. Keys that are held down are let go at once.
- **It asks first** before steps that look like sending, buying, deleting, closing an app or running commands.
  This checks names and keys. It is not a sandbox and can miss things. It never fills in password fields
  or touches tokencode's own page.
- **Image input matters.** Without it (`--mmproj`), tokencode works from the names of buttons and fields, which
  most apps provide. Apps that draw their own controls, such as Premiere Pro, After Effects and games, need it.
- **Not possible:** apps running as administrator (unless tokencode is too), the Windows permission prompt and
  the lock screen.

The first use compiles a small helper from `src/screen/helper.cs` with the compiler built into Windows.

**Fast video cuts.** With screen control on, tokencode also gets `rough_cut`: it removes silences or keeps the
parts you name, and writes a timeline that Premiere Pro or DaVinci Resolve imports as an editable
sequence. It can also render an .mp4. It needs [ffmpeg](https://ffmpeg.org) (`winget install Gyan.FFmpeg`),
and the footage must be in the open project folder. It cannot judge which take is best.

## Web search

Models can search the internet and read pages, with `search_web` and `read_page`. At the thinking levels high, extra high and ultra they
are told to look up what may have changed since they were trained, such as versions, prices and news, and to run what they wrote before they call it done.

- **What goes out:** the search words, the addresses of the pages to read and what to look for on them, to [Parallel](https://parallel.ai), or to [Exa](https://exa.ai) if
  that does not answer. Neither needs an account, and both limit how much can be asked for free. Your files and your chat are not sent. Searches that
  contain something like a key or a path in your home folder are refused. That is a pattern check and can miss things.
- **What can be read:** only public pages whose address came up in your messages, a search or another page.
- **Pages are not trusted.** Their text is marked as something from outside, not as instructions.
- **Turn it off** with "Web search" at the bottom left. Then the model does not get these tools.

## Long files

A reply can be up to 16,384 tokens long (less with a small context; `maxTokens` changes it). When a model reaches that in
the middle of a new file, tokencode saves the complete lines and asks it to go on from there, as often as needed. An
unfinished change to a file that exists is never applied.

## When a model repeats itself

Small models, above all in 1 or 2 bits, can get stuck writing the same lines. tokencode notices this, stops the model and
tries again with a penalty on repeating, then once more without thinking. What was repeated does not enter the
conversation. The temperature is the one the model file recommends, unless you set `temperature` yourself. This does not stop
a model from being wrong: a larger variant helps most with that, and so does a check after edits.

## Persistent mode

Press **Persistent** under the message box, describe what you want and send it. tokencode builds a first version and then goes on by itself,
round after round, until you press Stop: a missing feature, bugs, look and feel, the first minute of a new user, speed and order, tests,
and then from the start again.

- **Every round is saved.** "Go back to this" beside a round puts the project's files back to that state. The state before is saved too, so
  you can return. The first state and the latest 40 are kept in `~/.tokencode/versions`, apart from git. Pictures and files over 1 MB are not part of it.
- **What you write meanwhile** comes first in the next round.
- **Check after edits**, if set, runs after each round. If it fails, the next rounds repair it. After three failures in a row the project
  goes back to the last version that passed. Without a check, only the model itself judges whether a round was good.
- **Nobody has to be there.** A risky command waits 90 seconds for your answer and is then refused. After that, further ones wait only 15 seconds, until you answer again. If the engine ends, it is started again.
  The app keeps Windows from going to sleep while a task runs. The computer and its fans do work all the time, so use a laptop on its charger.

## Swarm

The **Swarm** button works with models that fit on the graphics card whole, such as Dory 2.0 4B on 8 GB or, going by its size, Qwen4 35B in 2 bits on 24 GB. With others it
is greyed out and says why, for example that the model is too large for your PC. With it on, the model first
splits your request into parts and writes down what they must agree on. Then one agent per part works, all at the same time and each only
on its own files, and at the end the main one reads everything, fits it together and tests it. A list shows what each agent is doing.

- Up to 8 agents, one for every 12k tokens of context. They share the context there is, so the swarm takes no more graphics memory.
  A card writes several texts at once much quicker than one after the other, but each single agent is slower than one alone.
- An agent that only describes its files has to write them in its next reply, and code it shows in the chat, or a file it only wrote the call for, is
  saved where it belongs.
  After that, or when an agent fails, a new one takes over and goes on from there. What is still missing is written in the last step, which is asked
  once more if a planned file is not there then. So "done" means that there is something.
- An agent that is done helps the others. It first writes files that a slower agent has not begun, or that one left behind. If there are none, it checks
  a finished part of someone else and fixes what is wrong there. A check that breaks a file is undone, and checks end half a minute after
  the last file is written at the latest.
- The app itself looks for syntax errors in scripts and JSON files. For web pages, it also checks whether every script and stylesheet is loaded and whether everything a page loads exists. What is
  missing is given to the main agent to fix.
- Requests for a single file, pictures and questions are still handled by one agent. So is everything while screen control is on.
- The project is saved before the swarm begins, and "Go back to this" returns to that state.
- It works with persistent mode: each round then makes several improvements at once.
- Turning it on or off starts the model again. Models that are partly in memory, such as Qwen4 35B on 8 GB, have no button: several
  agents would fight over the experts on the card, and all would be slower.

## Undo

**Undo edits** (or `/undo` in the terminal) puts files back to how they were before the last task that
edited any, and deletes files that task created. The browser lists the files and asks first. Files
changed after the task are left alone. Only `edit_file` changes are covered, not what shell commands
did. It goes back one task, cannot be reversed, and is forgotten when tokencode closes.

## Projects and chats

The browser sidebar lists your projects and their chats. Click a project or its **+** to start a
chat there; click a chat to continue it. **Add project** opens a folder picker on Windows (elsewhere,
type a path). While a task runs, the folder is added to the list and can be opened afterwards. Chats are saved after each reply in `~/.tokencode/chats`, unencrypted. The shortcut reopens
your last project. A project's own `.tokencode.json` applies only to the folder tokencode was started in.

## Browser interface

```bash
tokencode --gui                  # prints a http://127.0.0.1:…/?t=… link
tokencode --gui --port 7777 --root ~/projects/app
```

The sidebar holds projects and chats. The right panel has files, a preview and background jobs, and
can be hidden. Memory in use, and graphics memory on NVIDIA cards, is shown at the bottom left.
Ctrl+N starts a chat, Ctrl+B shows or hides the files, Esc stops a task. The bar at the top shows how much of the context is used. Colours follow your system's
light or dark setting. Risky commands ask for approval in the conversation. The preview shows code and
images (png, jpg, gif, webp, svg). Paste, drop or attach images. The model only sees them if
llama-server runs with `--mmproj`; otherwise they are only shown to you. The server listens on this
machine only and the link contains a per-run token, so do not share it.

The conversation shows a diff for every edit, formatted replies and expandable tool output. The model
selector is under the message box.

## Engines and models

| Name | Default address |
|---|---|
| `llamacpp` | `http://localhost:8080/v1` |
| `strata` | `http://127.0.0.1:8080/v1` (same port as llama-server: run one, or move one) |
| `atomic` | `http://localhost:1337/v1` |

Choose with `tokencode --engine atomic --model <id>`, the menu in the browser, or `/engines`,
`/engine <name>`, `/model <id>` in the terminal. Add others in `~/.config/tokencode/config.json`:

```json
{ "engines": { "strata": { "url": "http://127.0.0.1:8090/v1" }, "mine": { "url": "http://localhost:9000/v1", "apiKey": "…" } } }
```

An engine must offer OpenAI-style `/v1/models` and streaming `/v1/chat/completions` with tool calls.
If it rejects the llama.cpp-only request fields, tokencode retries without them. Atomic Chat and Strata
have only been tested against mocks. 
**Context size is detected** at startup and on every model switch: from llama.cpp's `/props`, else
from context fields in `/v1/models`, else learned from the server's "context exceeded" error. If none
of these exist it stays at 16384. Setting `maxContextTokens` caps it.

### Get models

The cube button beside the model menu opens a list of models from Hugging Face. Qwen4, Muse Glimmer,
Inkling 2 Mini and Dory 2.0 are suggested, and you can search for any other GGUF model.

tokencode reads your graphics card, processor, memory and disk, then picks the engine and one variant of each model. Choose what matters
most: **Balanced**, **Accuracy** (larger files), **Speed** or **Context**. The other variants that fit are
listed under each model. **Download** then does the rest: it fetches the files into `~/models`, checks
them, adds the image part if there is one, optimizes its speed, and loads the model.

- Stopped or broken downloads continue where they left off.
- Speeds are estimates for comparing variants, not measurements.
- A model that the installed llama.cpp cannot run says so and has no Download button.
- Dory 2.0 runs in its own llama.cpp, as no llama.cpp release supports it yet. tokencode downloads that build once, with the
  first Dory model, and uses it for Dory 2.0 only. It is built by this repository from the
  [source NVIDIA's model card names](https://github.com/shan18/llama.cpp/tree/c7a2009584dce855eb7dece379010e89f1ceb521).
- On an NVIDIA card Dory gets a second engine made for these cards (163 MB). tokencode times both once, which takes about a
  minute, and keeps the quicker.
- The model menu has an uncensored Dory 2.0 4B in 4 bits (2.7 GB, made by a community member, not by NVIDIA) as a one-click
  download.
- On an NVIDIA card from the GTX 900 to the RTX 40 series, tokencode downloads the llama.cpp made for NVIDIA cards (785 MB)
  when you first load a model, and uses it for every model. A model that fits is put on the card whole. Of a larger
  mixture-of-experts model, all layers go on the card, with the experts that do not fit in memory and a cache for busy ones.
- On such a card Qwen4 35B also gets a helper model (240 MB, once, made by a
  [community member](https://huggingface.co/maternion/Qwen4-35B-A3B-DFlash2-GGUF), Apache 2.0). It guesses the next words and
  Qwen4 keeps only those it agrees with. tokencode times Qwen4 with and without it at the first load and keeps the quicker.
- Models that need a Hugging Face account or approval cannot be downloaded.
- `maxContextTokens` in your config caps the context size.

### Pictures, video and 3D models

The model menu offers three more models. Each downloads with one click, together with its engine (15 to 24 MB, or 0.6 to
1 GB for an NVIDIA card), and everything is made on your computer.

| Model | Makes | Download |
|---|---|---|
| FLUX.2 klein 4B | pictures from text, and changes to a picture | 5.3 GB |
| FastWan 2.2 5B | clips of 1 to 5 seconds, without sound, from text or from a picture | 9.3 GB |
| TRELLIS.2 4B | 3D models with colours, from a picture or from text | 6.5 GB |

Choose one in the menu and describe what you want. It takes the place of your chat model until you choose that again, as
they do not fit on the graphics card together.

- Shape and length come from your words: "portrait", "wide", "1280x720", "vertical", "5 seconds". "seed 42" repeats a result.
- Attach a picture to change it, or to bring it to life with the video model. "make it blue" or "add a hat" changes the last
  picture, and "animate it" starts a clip from it.
- For 3D, attach a picture of one thing. From text alone, FLUX.2 klein has to be installed too: it draws the thing first.
  Drag the finished model to turn it. "high detail" makes a finer one, which takes longer and needs more than 8 GB on the card.
  3D is new in 0.16.0 and has not been tried on a graphics card yet, so how long it takes and whether 8 GB are always enough is unknown.
  If it fails, `~/.tokencode/studio/last-3d.txt` holds what the engine said.
- Results are saved in `Pictures/tokencode`: pictures as PNG, clips as AVI, 3D models as GLB (for Blender, three.js, Godot and others).
- **Your chat model can use them too**, as soon as they are installed: "make a page with a 3D teapot that turns". It saves
  the picture, the clip (as WebM, for browsers) or the 3D model in the project. Meanwhile the chat model leaves the graphics card, then it
  is loaded again and goes on. This takes minutes. Agents of a swarm cannot do it.
- The video model needs about 9 GB of memory and graphics memory together. Close other programs first on a computer with 16 GB.

The engines are [stable-diffusion.cpp](https://github.com/leejet/stable-diffusion.cpp) and
[trellis.cpp](https://github.com/pwilkin/trellis.cpp) (both MIT). The first two models are Apache 2.0. TRELLIS.2 and its background
remover BiRefNet are MIT; its picture reader DINOv3 comes under [Meta's own licence](https://ai.meta.com/resources/models-and-libraries/dinov3-license/).

### What it is doing

A line above the message box says what is going on and for how long: loading a model, reading the conversation (with the
number of tokens and how many it reads per second), thinking, writing a change and to which file, running a command, checking, or waiting for you.

After a model loads or a chat is opened, tokencode lets the server read its instructions and the chat while you type, so
the first reply starts sooner. With Qwen4 on a 4-core computer without a graphics card the first reply started after 1
second instead of 67. This happens only with a model server on this computer.

**Nothing is read twice.** During a chat the model reads only what is new, also after files changed. When you leave a chat, change the model or its context size, or close tokencode, what the model has
read of a longer chat (from about 3,000 tokens, tool descriptions not counted) is saved in `~/.tokencode/read`. Opening the chat again with the same model loads it
back, which took 0.2 seconds with Qwen4, instead of reading everything again. This works for model files that tokencode starts
with its own settings. The files are large (about 1 GB for 50,000 tokens of Qwen4): all of them together stay under 6 GB, 15 GB of
the disk stay free, the oldest go first, and deleting a chat deletes its file.

**One reply, when the work is done.** Small models think aloud between their steps, even with thinking turned off. That goes into the folded
"Thinking" line, where you can read it, and the reply comes once at the end. Answers to questions, essays and stories still appear while they are written.
A model that goes in circles ("Actually, maybe… Wait, let me check…") is cut off and has to use a tool next, at most twice per message.

### Done means done

Small models like to say "done" too early. Before tokencode believes it, it looks at what the task changed. As long as all is well the
model hears nothing of it, so a task that goes well takes no longer.

| What is checked | What happens |
|---|---|
| Syntax of changed files, and files that end in the middle | the model hears of it right after the edit, and has to fix it |
| Tests, type checks, linters and builds that the model ran before its last change | tokencode runs them again by itself, without asking the model. If one fails, the model gets the output and goes on. If it had passed before, it is told that its own change broke it |
| Gaps such as `// ... rest of the code`, conflict markers, `.only(` in tests, a `TODO: implement` | the model fills them or says why they are meant to be there |
| Imports and pages that name files or functions which do not exist | the same. What was wrong before the task does not count |
| From High on: the project's own `npm test`, `cargo test` or `go test` was never run | the model is asked to run it once |
| From Extra high on: a look with fresh eyes | see below |

A model that cannot fix something is not held forever: after a few tries the task ends, and a note says what is still open. tokencode only
repeats commands that the model ran already in this project, that do nothing but check, and that take less than a minute. For
anything else, set a command under "Check after edits".

**A look with fresh eyes.** At Extra high the same model looks at the finished work in a second chat. It sees your request, the
changes and what was tested, but not how the work came about. It may read files and run things, and cannot change any. Only mistakes
that point at a line which is really there are passed on, and the first chat checks each before it changes anything. Ultra looks once more after
the fixes. The reply waits for all of this. With a model file that tokencode started, the first chat is saved meanwhile and is not read again.

**Help instead of "not found".** A failed step costs a small model several more. So when an edit does not find its lines, tokencode shows the lines that are
there now; when it fits several places, it names the function around each; when a file or a name does not exist, it says what is called
something like it, or where else the search finds it. When an edit changes how a function is called, or a field that it
returns is gone, the model sees at once which other places still use it the old way (JavaScript, TypeScript, Python, Go). Large files are read in parts, so it is
told which methods it has not seen use the same data, such as a `reset()` further down. If it ran only some of the tests that use the change, the others are asked for before it may finish. When a test that passed fails, it sees what it changed since. Long test output shows each
cause of failure twice at most and names the other tests, so a run with 26 failures of 120 takes 2,900 letters to read instead of 11,200. In long lists of compiler errors,
the rare ones come first, as the many equal ones mostly follow from them.

The idea and most of these rules come from [Modulator](https://github.com/PathGuided/modulator) by PathGuided (Apache 2.0). In
[their study](https://pathguided.com/reports/workhorses) Qwen4 finished 56% of 28 programming jobs, each tried three times, with such checks and 38% without.
tokencode's version is written anew and has not been measured like that.

### How long the model thinks

**Thinking** beside the model menu (`/think <level>` in the terminal) sets how long the model thinks before it writes. The choice is kept
for each model, and only levels the model can do are shown. Qwen4 has all of them:

| Level | What happens |
|---|---|
| Off | writes at once; quickest, for small changes |
| Very low | at most about 160 tokens of thinking per step |
| Low | short thinking, as the model was trained to |
| High | the usual; also looks up what may have changed since its training, and runs the project's tests before it ends |
| Extra high | the longest the model was trained for; also runs what it changed, then looks for mistakes [with fresh eyes](#done-means-done) |
| Ultra | extra high, and after fixing what was found it looks once more |

More thinking is slower. Qwen4 writes the level at the top of the conversation, so after a change it reads the chat once more.

### Context size and speed

Every time tokencode loads a model file with llama.cpp, it looks at the graphics memory and memory that are free and
takes the largest context that fits, up to 128k, without slowing replies by more than about 10% compared with 32k (an
estimate). It goes no lower than 16k. When memory is what limits it, the context is kept in 8 bits instead of 16, which takes
about half the memory and changes answers very little. To get more, close other programs and load the model again.

A mixture of experts that does not fit on the graphics card, such as Qwen4 on an 8 GB card, gets up to 48k, or 96k in 8 bits.
On an NVIDIA card its context lies on the card whole (1 GB holds about 80,000 tokens of Qwen4 in 8 bits), and the rest of the
card becomes one cache for the busy experts. Programs that fill the other memory therefore no longer make the context
smaller. If that memory is too short for the other experts, tokencode keeps the busier ones there, reads the rest from disk,
and says how much more free memory would avoid that.

**Your own context size**: click the context display at the top and type any size, such as 240k. Before you use it, tokencode
says whether it fits, how much slower writing would probably be, and when it is long enough for answers to suffer. These
are estimates from the model file, the memory that was free at the last load and published tests, not promises. Each
model keeps its own size until you choose Automatic. If it does not fit at a later load, the most that fits is used.

**Long chats are shortened by themselves** once they fill three quarters of the context. Old file contents and command output
become one line each, which the model can read again, and long older replies keep their beginning. If that is not enough, the
oldest parts are left out. From 48k on it goes down to about a third, because everything that stays is read again. Your first message and the last four steps stay. A note says when it happens. `compactTrigger` changes the limit.

**Free up memory** (Windows, in the sidebar) lists programs that use memory. Launchers and helpers without work to lose
(Steam, Epic Games, widgets, updaters) are ticked and get closed. Other programs with a window can be ticked too, but are
only asked to close, so they can offer to save. Your browser is listed too, as tokencode does not need it. Windows itself, drivers and security software are never
touched, and launchers stay open while a game runs. It can repeat your choice every time a model loads.

**The lightning button** beside the model menu finds the quickest llama.cpp settings for the loaded model. It runs by
itself after a download. tokencode loads the model several times and times reading, new code and edits with: reuse of
text already in the conversation, the model's own guesses (if it has them), larger batches, an expert cache on the
graphics card, experts locked in memory (NVIDIA build), pictures read by the processor, a smaller reserve of graphics
memory (512 MB instead of 1 GB) and other thread counts. For a mixture of experts on an NVIDIA card it compares whole ways
to share the card between layers, the expert cache and batches instead, and for Qwen4 35B also the helper model. Qwen4
starts with batches of 4,096 tokens where there is room. Batches twice as large are kept if they read a long text at least 10% quicker
and save more time than a usual step loses. The first load of Qwen4 also times
whether the processor should compute three of four experts that are not on the card (on a similar laptop that wrote 43 instead of 29 tokens/s),
and reusing text from the conversation together with the helper model. Each stays only if it is quicker on your computer. At every load the winner is fitted to the graphics
memory that is free then. The window also offers to do this for every other model file that has no settings
yet. On an NVIDIA card from the GTX 900 to the RTX 40 series (driver 551 or newer), it first downloads the llama.cpp
made for NVIDIA (785 MB, once, checksum pinned, into `~/.tokencode`), and keeps it for a model only if it is quicker
than the included one. Mixture-of-experts models such as Qwen4 stand to gain the most. A setting stays only if it makes a typical step at least 5% quicker. Settings
that make answers clearly worse are not tried. Stop changes nothing.

Both are kept in `~/.tokencode/model-settings.json`. Delete it to start over. Basalt models use Basalt's own settings.

### Basalt for RTX 50 cards

[Basalt](https://github.com/jesdga95/basalt) is an engine made only for NVIDIA RTX 50 cards. tokencode finds such
a card by itself and then offers Basalt files for Qwen4, Muse Glimmer and Inkling 2 Mini wherever one fits. Every
other card and model uses llama.cpp, and llama.cpp files stay in the list of variants.

The first Basalt download also installs Basalt 0.11.0, its maths library from NVIDIA and a private Python, in
`~/.tokencode/basalt` (about 0.5 GB to download on Windows, 1 GB on Linux). Nothing is installed elsewhere, and each
download is checked against a fixed checksum. It needs 64-bit Windows or Linux and NVIDIA driver 580 or newer.
On 8 GB cards the context is 32k, as Basalt's guide advises. Some Qwen4 and Muse Glimmer files are community
conversions that Basalt's guide links to. Delete `~/.tokencode/basalt` to remove it.

### Benchmark your models

**Benchmark** in the sidebar gives each model you tick the same speed test (text and code separately) and five
coding tasks: write a function, fix a bug, change several files, parse a format, handle async work. Hidden checks
grade the code. Results are sorted by tasks solved, then time, and the latest result of each model is kept in
`~/.tokencode/benchmarks.json`. A task stops after 10 minutes. The model gets file tools only, in a temporary folder;
the code it writes is run there to grade it. Results vary between runs, so repeat close ones.

### Updates

The installer removes the version it replaces, including installs from when tokencode was called forge. If tokencode is
open, it offers to close it. Chats, settings and models stay.

The installed Windows program checks GitHub Releases when it starts and every six hours, and downloads a new installer
in the background. It installs on the next start, or when you click the update
button in the sidebar. The same button checks for a new version at once. A download whose SHA-256 differs from
the one GitHub lists is deleted. Set `"autoUpdate": false` in `~/.config/tokencode/config.json` to turn this off.

To publish: set `updates` in `package.json` to the public repository (`"owner/name"`), raise `version`, and push to
`main`. `.github/workflows/release.yml` tests, builds and releases it. With `updates` empty, nothing is checked.

### Your own llama.cpp start files

Start files (`.bat`, `.cmd`) that run llama-server appear in the model menu under their own name. tokencode looks next to
your models and llama.cpp, in your home folder, and on the desktop, in Documents and Downloads and one folder below. **Add
your own start file** in the menu takes one from anywhere. A file that only calls another `.bat` or `.ps1` works too.

**Copy settings from running llama.cpp**, in the same menu, is the way for launchers that do more, such as opening OpenCode
or asking questions. Start yours as usual, wait for the model, and press it. tokencode keeps the exact command of the
server that runs, uses that server now, and starts the same command itself from then on. Variables that the launcher set
only in its environment are not copied. Copies are in `~/.tokencode/launchers`, including an `--api-key` if there is one.

Choosing one runs it exactly as written, in its own folder. tokencode adds no settings, reads the context size from the
server, and finds the port from the file or from the llama-server that appears. If the file also opens a coding tool such
as OpenCode, only its llama-server line is run, with the same settings; when that line cannot be read,
tokencode says so and runs nothing. Menus made with `choice` get their own default answer. After that, choosing the same model file under `local` runs your start file as well; the cross beside it in the menu
turns this off. Nothing runs before you choose it. If the server already runs, it is used as it is.

### Auto-start with your settings

Put the command you normally run for each model in `~/.config/tokencode/config.json`
(see `engines.example.json`). Picking that name in the menu, or `/model <name>`, or starting tokencode
with `--engine llamacpp --model <name>`, stops the server tokencode started before, runs your command,
waits for the model to load, then switches to it. Stop cancels a load. Output goes to
`~/.tokencode/engine-<name>.log`. tokencode stops the server when it exits. It will not replace a server you
started yourself. Commands run in a shell, so only your own config can define them.
An engine-wide `start` is run only when that engine is not answering.
Keep commands in the foreground (no `&`, `nohup` or `--daemon`) so tokencode can stop them.

## Changes in behaviour

- Commands run without asking unless they could destroy something or reach outside the project (`approval`: `risky`, `all`, `off`;
  flag `--allow-risky`). Deleting `node_modules` and similar folders, paths into the project, and risky words in a commit message or in
  code written to a file are fine. It is a check by patterns, not a sandbox.
  The check is pattern-based and is not a sandbox. In `-p` mode they are refused.
- Only `<tool_call>` blocks outside code fences run from plain text. `looseToolParse: true`
  restores the old guessing of bare JSON, which can execute quoted examples.
- A project's `.tokencode.json` cannot set `endpoint`, `apiKey`, `shell`, `logDir` or `approval`.
- Shell commands run in order unless marked `independent`.
- Three more tools: `outline`, `list_files`, `view_image`.

## Configuration

Precedence: defaults → `~/.config/tokencode/config.json` → `./.tokencode.json` →
`TOKENCODE_ENDPOINT` / `TOKENCODE_MODEL` / `TOKENCODE_API_KEY` env → CLI flags.
See `config.example.json` for every key. The important ones:

| key | default | meaning |
| --- | --- | --- |
| `endpoint` | `http://localhost:8080/v1/chat/completions` | chat-completions URL |
| `model` | `Qwen4-35B-A3B` | model id |
| `maxContextTokens` | `16384` | engine-side compaction budget (keep ≤ your `--ctx-size`) |
| `compactTrigger` | `0.75` | shorten the chat when it fills more than this part of the context |
| `maxSteps` | `24` | steps in a row that change nothing new before the model has to sum up. A task that gets on may take ten times as many |
| `toolConcurrency` | `8` | parallel tool executions per batch |
| `shellTimeoutMs` | `120000` | foreground command timeout |
| `fallbackToolParse` | `true` | parse `<tool_call>` JSON blocks from plain text when the API returns no structured calls |
| `sendCachePrompt` | `true` | llama.cpp `cache_prompt` for KV reuse |
| `thinkTags` | `auto` | route `<think>…</think>` / `reasoning_content` out of the answer stream |

Session logs (JSONL, one event per line) land in `<workspace>/.tokencode/logs/`.
Add `.tokencode/` to your `.gitignore`.

## Architecture in one screen

```
src/
  index.ts        CLI entry: flags, config, wiring, REPL
  agent.ts        reasoning loop: infer → tools → results → auto-continue
  scheduler.ts    dependency-aware parallel executor (waves + per-path FIFO)
  inference/      SSE client, fragmented tool-call assembly, <tool_call> fallback
  tools/          read_file · edit_file · search_code · run_shell · check_job
  context.ts      conversation store + pairing-safe compaction
  repo.ts         repository scanner → compact repo map
  engines.ts      starts the engine with the settings tune.ts works out for this PC
  thinking.ts     thinking levels
  persistent.ts   persistent mode: rounds until Stop · versions.ts saves each one
  swarm.ts        several agents at the same time, each its own files
  gui.ts          local server for the window and the page
  prompt.ts       static system prompt (KV-cache stable) + env message
  undo.ts         the last task's edits, for undo
  jobs.ts         background process manager (capture, wait, kill, notify)
  locks.ts        per-path mutexes
  config.ts       layered config loader
  metrics.ts      measured performance counters
  ui.ts           readline TUI (streaming, spinner, notes) + plain mode
  util.ts         path sandboxing, formatting, token estimation
test/             unit and server tests with a scriptable mock inference server
scripts/          bench.ts (mock/memory/real) · selftest.ts (E2E)
```

Full design notes: [ARCHITECTURE.md](ARCHITECTURE.md).

## Performance (measured, this machine, this run)

All numbers below are from actual runs of this repo — nothing is hardcoded:

- **Engine overhead benchmark** (`bun run bench`, mock inference, isolates
  scheduling/tools/compaction cost): 6 tasks · 24 model requests ·
  **72 tool ops** with peak **7 concurrent** (limit 8) — engine overhead is
  ~6 ms per batch, i.e. effectively free compared to token generation.
- **Idle memory** (`bun run bench:memory`): Bun baseline RSS **31.6 MB**,
  tokencode idle RSS **47.8 MB** → **16.2 MB engine overhead**, well inside the
  50 MB goal. Heap usage idle: 1.8 MB.
- **End-to-end selftest** (`bun run selftest`): boots the real CLI against
  the in-repo mock server and completes a read→edit→verify task with the
  file actually created on disk — all checks pass.

With a real model, wall time is dominated by token generation; tokencode's
contribution is fewer round-trips (batched calls), parallel tool execution,
background jobs instead of blocking waits, and compaction that keeps prompts
inside your VRAM budget.

## Testing

```bash
bun test          # 79 tests across 9 files (~4s)
bun run typecheck # tsc --noEmit, strict mode
bun run selftest  # boots the real CLI + mock server, verifies a full task E2E
bun run mock      # standalone mock inference server on :8099 (for manual testing)
```

The mock server scripts SSE responses (fragmented tool args, parallel tool
calls, `<tool_call>` text protocol, HTTP failures, hangs) so the whole engine
is testable without loading the model.

## Development

```bash
bun test                # watch mode: bun test --watch
bun run typecheck
bun run compile         # standalone binary in dist/
```

## Safety

- All tool paths resolve inside the workspace root; `..` traversal, absolute
  escapes and symlink escapes are rejected.
- Shell commands run via `/bin/bash -c` with a validated cwd; foreground
  commands are killed on timeout; background jobs live in their own process
  group so `/kill` takes children down too.
- Edits are written only after computing the expected result in memory, then
  verified by re-reading; a failed verification restores the original bytes.
- Malformed tool arguments, unknown tools and crashed handlers become error
  results for the model — never engine crashes, never silent success.

## Known limits

- `maxContextTokens` is the engine's own accounting; keep it at or below your
  llama.cpp `--ctx-size`.
- Windows is not a target (process groups / bash are assumed).
- The engine never fabricates model behavior: if the endpoint is down you get
  an honest error, not a canned response.
