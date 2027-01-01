/**
 * Fits a model to this computer. The context size follows the memory that is free right now, at every load.
 * `optimize` times llama.cpp settings on the real model and keeps what is quicker. It only tries settings
 * that leave the answers as good as before. The context may be kept in 8 bits, which changes them very little.
 */
import fs from "node:fs";
import os from "node:os";
import { readLayout, type Layout } from "./gguf";
import { cardLeft, freeNow, type Free } from "./hardware";
import * as helper from "./helper";
import { estimate, measured, SMALL_CONTEXT } from "./hub";
import { startServer, stopServer } from "./launcher";
import { cudaServer, launchArgs, LOCAL_PORT, modelSettings, saveSettings, type LocalModel } from "./models";

const GiB = 1024 ** 3, STEP = 4096;
const SPARED = 0.7 * GiB; // with the working memory in `estimate`, this covers the 1 GB and the buffers
/** Under this an agent keeps having to summarise, so it is used even when memory is short. */
const SMALL = 16384, USUAL = 32768, MOST = 131072, CACHED = 49152;

/** The largest context that fits in `free` without making replies over 10% slower than the usual size does. */
export function chooseContext(l: Layout, free: Free, limit = Infinity, cached = CACHED): { context: number; tight: boolean } {
  const top = Math.min(l.context, MOST, limit);
  const at = (c: number) => estimate(l, free, c), fits = (c: number) => at(c).needs <= free.vram + free.memory && roomy(c);
  // Graphics memory that the context takes is lost to the expert cache, which is what makes these models quick.
  const roomy = (c: number) => !l.experts || !free.vram || c <= cached || at(c).needs <= free.vram;
  const sizes = [top];
  for (let c = Math.ceil(top / STEP) * STEP - STEP; c >= SMALL; c -= STEP) sizes.push(c);
  const fitting = sizes.filter(fits);
  // llama.cpp keeps 1 GB of the card free, and moves layers to the slow processor for that. A model that can be on the
  // card whole stays there, so the context gives way.
  const whole = l.experts ? undefined : fitting.find((c) => c >= Math.min(USUAL, top) && at(c).needs + SPARED <= free.vram);
  if (whole) return { context: whole, tight: false };
  if (!fitting.length) return { context: Math.min(SMALL, top), tight: true };
  const usual = at(Math.min(USUAL, fitting[0]!)).speed;
  return { context: fitting.find((c) => at(c).speed >= usual * 0.9)!, tight: false };
}

/** Raise this when `Layout` gains something, so that files are read again. */
const SHAPE = 3;
/** How the file uses memory. Reading and measuring take a few seconds, so the answer is kept. */
async function shape(server: string, m: LocalModel): Promise<Layout> {
  const saved = modelSettings()[m.file]?.shape;
  if (saved?.bytes === m.bytes && saved.v === SHAPE) return saved.layout;
  const n = Number(m.file.match(/-00001-of-(\d{5})\.gguf$/i)?.[1] ?? 1);
  const files = Array.from({ length: n }, (_, i) => m.file.replace(/-00001-of-(?=\d{5}\.gguf$)/i, `-${String(i + 1).padStart(5, "0")}-of-`));
  const open = ((file: string) => Promise.resolve(new Response(Bun.file(file).stream()))) as unknown as typeof fetch;
  const plain = await readLayout(files.map((f) => ({ url: f, bytes: fs.statSync(f).size })), open);
  const layout = (await measured(server, m.file, plain)) ?? plain;
  saveSettings(m.file, { shape: { bytes: m.bytes, layout, v: SHAPE } });
  return layout;
}

/** What to make room for. */
export interface Want { /** tokens read at once */ batch?: number; /** bytes on the card for something else */ spare?: number }
/** Kept free on the card, for what other programs take later. `Free` leaves out 1 GiB, and the rest of that is used here. */
const KEPT = 0.25 * GiB;
/** Windows lets a card use half of the memory. One layer over that and llama.cpp looks up every expert the slow way. */
const lockable = (free: Free) => Math.min(free.memory, (free.ram ?? os.totalmem()) / 2 - 0.75 * GiB);
const MiB = 1024 ** 2;
/** Bytes on the card besides experts. Until they were seen there, half a GiB covers CUDA and what the file does not tell. */
const besides = (l: Layout, context: number, batch: number) => (l.card ?? l.resident - l.experts - (l.words ?? 0) + GiB / 2) + l.window + l.perToken * context + batch * 0.25 * MiB;
/**
 * What an NVIDIA card does for a model whose experts do not fit on it: every layer runs there, as many experts as can be
 * locked stay in memory, and all that is left of the card is one cache for the busy ones. Replaying which experts Qwen4
 * picks (2 bits, 8 GB card) gave 10 MB to copy per token this way, and 47 MB with the fixed 1536 MiB used before, which
 * left 2 GB of the card empty. With too little memory for the rest of the experts, the busy ones get a second cache there
 * and the others are read from disk, which llama.cpp then does in parallel instead of page by page. Two published tests on such cards read a prompt twice as fast with batches of 2048 as with 512.
 */
export function usual(l: Layout, whole: boolean, free: Free, cuda: boolean, context = USUAL, want: Want = {}): string[] {
  if (whole) return free.vram ? ON_CARD : []; // or llama.cpp may still move layers off it
  const layers = l.layers;
  if (!cuda || !l.experts || !layers || !free.vram) return [];
  const each = sizes(l), room = (batch: number) => free.vram + GiB - KEPT - besides(l, context, batch) - (want.spare ?? 0);
  const plan = (batch: number, limit: number, least: number) => {
    let away = layers, held = l.experts;
    while (away && held > limit) held -= each[--away]!;
    const cache = Math.floor(Math.min(held, room(batch) - (l.experts - held)) / MiB / 64) * 64;
    return cache < least ? null : { batch, away, cache, held };
  };
  const batches = [...new Set([want.batch ?? 2048, 512])];
  const locked = batches.map((b) => plan(b, lockable(free), 1024)).find(Boolean), p = locked ?? batches.map((b) => plan(b, Infinity, 512)).find(Boolean);
  if (!p) return []; // too tight for this: llama.cpp works it out
  const over = free.memory - (locked ? p.held : 0), tier = locked ? 0 : Math.floor((Math.min(over, l.experts) / MiB - 512) / 512) * 512;
  return [...ON_CARD, "-ncmoe", String(p.away), "--moe-cache-mib", String(p.cache), "--moe-cache-cpu-share", "0", ...(p.batch === 512 ? [] : ["-ub", String(p.batch)]), ...(locked ? ["-lm", "none"] : []),
    ...(tier >= 1024 ? ["--moe-cache-host-mib", String(tier)] : []), ...(!locked || over < 2.5 * GiB ? ["--cache-ram", "512"] : []), ...(l.lazy ? ["-ot", "per_layer_token_embd=CPU"] : [])];
}
const sizes = (l: Layout) => (l.each?.length === l.layers ? l.each! : Array<number>(l.layers!).fill(l.experts / l.layers!));
/** More free memory that would let all experts stay in it, in bytes. 0: they do. */
function missing(l: Layout, free: Free, context: number, spare: number): number {
  const room = free.vram + GiB - KEPT - besides(l, context, 512) - spare - GiB, all = sizes(l);
  let held = l.experts;
  for (let n = all.length; n && l.experts - held + all[n - 1]! <= room; n--) held -= all[n - 1]!;
  return Math.max(0, held - lockable(free));
}
/**
 * The context for such a model. It lies on the card, where 1 GB holds about 80,000 tokens of Qwen4 in 8 bits, and takes that from
 * the cache. From 3.2 GB on a larger cache hardly helps. Short memory does not count: a smaller context would not free any.
 */
function wide(l: Layout, free: Free, limit: number, spare: number): number | null {
  const top = Math.min(l.context, CACHED * 2, limit), fits = (c: number) => free.vram + GiB - KEPT - besides(l, c, 2048) - spare >= (c > 65536 ? 3.2 : c > USUAL ? 2 : 1) * GiB;
  for (let c = top; c >= Math.min(SMALL, top); c = Math.ceil(c / STEP) * STEP - STEP) if (fits(c)) return c;
  return null;
}
/** The model's own guesses need their layer and a context for it on the card. */
const GUESS = ["--spec-type", "draft-mtp", "--spec-draft-n-max", "2"];
const guessing = (l: Layout, context: number) => (l.guess ?? l.experts / (l.layers || 1)) + 0.15 * l.perToken * context + 0.25 * GiB;
/** Ways to share an NVIDIA card between batches, cache and guesses, for `optimize` to time. Each replaces the others. */
export function layouts(l: Layout, free: Free, context: number): Trial[] {
  const of = (want?: Want) => usual(l, false, free, true, context, want);
  const out: Trial[] = [
    { name: "one large cache for busy experts", args: of() },
    { name: "smaller batches and a larger cache", args: of({ batch: 512 }) },
    { name: "a cache sized by llama.cpp", args: [...ON_CARD, "-cmoe", "--moe-cache-fit", "--fit-target", "512"] }, // any -ot or -ncmoe would switch this off
  ];
  const guess = of({ batch: 512, spare: guessing(l, context) });
  if (l.mtp && guess.length) out.push({ name: "the model's own guesses, with room made for them", args: [...guess, ...GUESS] });
  return out.filter((t, i) => t.args.length && out.findIndex((x) => x.args.join() === t.args.join()) === i).map((t) => ({ ...t, instead: true }));
}
const ON_CARD = ["-ngl", "99", "-fa", "on"];

/** The prompt cache takes up to 2 GB of memory. With little to spare, the experts need it more. */
const SPARE = ["--cache-ram", "0"];
/**
 * Experts locked in memory can be looked up and copied by the card itself. llama.cpp does this unasked only with 4 GB
 * to spare. Windows lets a card use half of the memory, so some layers may have to go on the card. null: no room.
 */
export function locked(l: Layout, free: Free, context: number, ram = os.totalmem()): string[] | null {
  if (!l.experts || !l.layers || !free.vram) return null;
  const limit = Math.min(free.memory + GiB / 2, ram / 2 - GiB / 4), n = Math.min(l.layers, Math.floor((l.layers * limit) / l.experts));
  const spare = limit - l.experts > 2 * GiB ? [] : SPARE;
  if (n >= l.layers) return ["-lm", "dio", ...spare];
  const card = l.experts * (1 - n / l.layers) + (l.resident - l.experts) + l.perToken * context + l.window + 1.2 * GiB; // buffers and a small cache
  return n > 0 && card <= free.vram ? ["-ngl", "99", "-ncmoe", String(n), "-lm", "dio", ...spare] : null;
}
/** Locked memory must really be free. When it is not, the usual settings are safer than the saved ones. */
export function safe(args: string[], r: Ready): string[] {
  if (r.whole && !args.includes("-ngl")) args = [...r.args, ...args]; // saved before models were forced onto the card
  const file = helper.ready(), at = args.indexOf("-md");
  if (at >= 0 && !file) args = args.filter((_, i) => i < at || i >= at + helper.flags("").length); // it was deleted
  if (!r.layout || !(args.includes("-lm") || args.includes("--moe-cache-mib"))) return args;
  if (args.includes("--moe-cache-mib") && args.includes("-ncmoe")) return refit(args, r, r.layout);
  const n = Number(args[args.indexOf("-ncmoe") + 1]), share = args.includes("-ncmoe") && r.layout.layers ? Math.min(1, n / r.layout.layers) : 1;
  return r.layout.experts * share <= r.free.memory + GiB / 2 ? args : r.args;
}

const after = (a: string[], flag: string) => a.lastIndexOf(flag) + 1;
/** What guesses of any kind take on the card. */
const spare = (args: string[], l: Layout, context: number) => (args.includes("-md") ? helper.ROOM : args.some((a) => a.includes("draft-mtp")) ? guessing(l, context) : 0);
/** The same split of the card, for what is free now. Other programs may hold more of it than when it was timed, or less. */
function refit(args: string[], r: Ready, l: Layout): string[] {
  const drop = (a: string[], flag: string) => { const i = after(a, flag); if (i) a.splice(i - 1, 2); };
  const off = args.includes("--no-mmproj-offload") ? r.image ?? 0 : 0, free = { ...r.free, vram: r.free.vram + off, memory: r.free.memory - off };
  const now = usual(l, false, free, true, r.context, { batch: after(args, "-ub") ? Number(args[after(args, "-ub")]) : 512, spare: spare(args, l, r.context) });
  if (!now.length) return r.args;
  const out = [...args];
  for (const flag of ["-ncmoe", "--moe-cache-mib"]) out[after(out, flag)] = now[after(now, flag)]!;
  for (const flag of ["-ub", "-lm", "--moe-cache-host-mib", "--cache-ram"]) { drop(out, flag); if (after(now, flag)) out.push(flag, now[after(now, flag)]!); }
  return out;
}
/** Adds settings that change what is on the card, and shares it out again. */
const adding = (more: string[], r: Ready) => (from: string[]) => (from.includes("-ncmoe") && r.layout ? refit([...from, ...more], r, r.layout) : [...from, ...more]);
/** From what is left of the card with the model loaded follows what it really takes there. The next start fills the card to that. */
function learn(m: LocalModel, r: Ready, args: string[], left?: number): Ready {
  const l = r.layout, n = Number(args[after(args, "-ncmoe")]), cache = Number(args[after(args, "--moe-cache-mib")]);
  if (left === undefined || !l?.each || !after(args, "-ncmoe") || !after(args, "--moe-cache-mib") || spare(args, l, r.context)) return r;
  const batch = after(args, "-ub") ? Number(args[after(args, "-ub")]) : 512, own = l.resident - l.experts - (l.words ?? 0);
  const card = r.free.vram + GiB - left - cache * MiB - l.each.slice(n).reduce((a, b) => a + b, 0) - (besides({ ...l, card: 0 }, r.context, batch));
  if (card < own || card > own + 2 * GiB) return r; // another program started or ended meanwhile
  const shape = modelSettings()[m.file]?.shape;
  if (shape) saveSettings(m.file, { shape: { ...shape, layout: { ...shape.layout, card } } });
  const layout = { ...l, card };
  return { ...r, layout, args: refit(r.args, r, layout) };
}

export interface Ready { context: number; note: string; whole: boolean; layout: Layout | null; args: string[]; free: Free; /** how the context is stored */ kv: string[]; /** bytes for the part that reads pictures */ image?: number }
/** Call this while no model is loaded, or its memory counts as taken. */
export async function fit(server: string, m: LocalModel, limit = Infinity, free?: Free): Promise<Ready> {
  try {
    let l = await shape(server, m);
    const f = { ...(free ?? (await freeNow(server))) };
    const image = m.mmproj ? fs.statSync(m.mmproj).size * 1.2 : 0;
    if (f.vram > image) f.vram -= image; else f.memory -= image;
    let { context, tight } = chooseContext(l, f, limit), kv: string[] = [];
    if (f.vram && l.experts && l.perTokenSmall && estimate(l, f, context).needs > f.vram) { l = { ...l, perToken: l.perTokenSmall, perTokenSmall: undefined }; kv = SMALL_CONTEXT; ({ context, tight } = chooseContext(l, f, limit, CACHED * 2)); } // room for experts
    if (l.perTokenSmall && context < Math.min(l.context, MOST, limit)) {
      // Half the memory per token buys more context, not just more free memory.
      const small = { ...l, perToken: l.perTokenSmall }, more = chooseContext(small, f, limit, CACHED * 2);
      if (more.context >= context * 1.25 || (tight && !more.tight)) { ({ context, tight } = more); l = small; kv = SMALL_CONTEXT; }
    }
    const extra = helper.suits(l) ? helper.ROOM : 0, small = l.perTokenSmall ? { ...l, perToken: l.perTokenSmall, perTokenSmall: undefined } : l;
    const own = server === cudaServer() && l.experts && l.layers && f.vram && estimate(l, f, Math.min(USUAL, limit)).needs > f.vram ? wide(small, f, limit, extra) : null;
    if (own) {
      const args = usual(small, false, f, true, own), more = args.includes("-lm") ? 0 : missing(small, f, own, extra) + 0.1 * GiB, k = `${Math.round(own / 1024)}k`;
      const note = more ? `Context: ${k}. Memory is short, so the less used parts of this model are read from disk. It would be quicker with ${(more / GiB).toFixed(1)} GB more free: close other programs, or press Free up memory.` : `Context: ${k}, from ${(f.vram / GiB).toFixed(1)} GB of graphics memory and ${(f.memory / GiB).toFixed(1)} GB of memory free for the model.`;
      return { context: own, layout: small, whole: false, args, free: f, kv: small === l ? kv : SMALL_CONTEXT, image, note };
    }
    const size = (n: number) => `${(Math.max(0, n) / GiB).toFixed(1)} GB`;
    const had = `${f.vram ? `${size(f.vram)} of graphics memory and ` : ""}${size(f.memory)} of memory`;
    const need = estimate(l, f, context).needs, whole = need + (l.experts ? 0 : SPARED) <= f.vram, smaller = l.resident + l.lazy - (need - f.vram - f.memory);
    const slow = `This model needs about ${size(need)} of memory and ${size(f.vram + f.memory)} is free, so parts of it are read from disk again and again, which is slow. Close other programs${smaller > l.lazy + GiB ? `, or choose a variant of at most ${size(smaller)} under Find models` : ""}. Context: ${Math.round(context / 1024)}k.`;
    return { context, layout: l, whole, args: usual(l, whole, f, server === cudaServer(), context), free: f, kv, image, note: tight ? slow : `Context: ${Math.round(context / 1024)}k, from ${had} free for the model.` };
  } catch {
    return { context: Math.min(modelSettings()[m.file]?.context ?? USUAL, limit), note: "", whole: false, layout: null, args: [], free: { vram: 0, memory: 0 }, kv: [], image: 0 }; // an unusual file: llama.cpp may still read it
  }
}

// ---- speed

/** Tokens per second: reading, writing new code, and writing code that is largely in the conversation already. */
export interface Speed { read: number; fresh: number; edit: number; /** graphics memory still free meanwhile */ left?: number }
export interface Tuned { args: string[]; before: Speed; after: Speed; at: number; /** the llama.cpp that won, and all that were compared */ server?: string; servers?: string[]; /** which set of trials was run */ trials?: number; /** was timed with its helper model */ helper?: boolean }
/** Raise this when `rounds` gains trials worth repeating the work for. */
const TRIALS = 6;
export const upToDate = (m: LocalModel, server: string) => !!settled(m, server) && modelSettings()[m.file]!.speed!.trials === TRIALS;
/** `needs` and `unless` name a setting that must or must not be in use already. */
export interface Trial { name: string; args: string[]; server?: string; needs?: string; unless?: string; /** use `args` in place of the settings so far */ instead?: boolean; /** works out the settings from those so far */ build?: (from: string[]) => string[] }

/** Saved settings, if they were found with the llama.cpp that is used now. */
export function settled(m: LocalModel, server: string): { server: string; args: string[] } | null {
  const t = modelSettings()[m.file]?.speed;
  if (!t || (t.servers ? !t.servers.includes(server) : server === cudaServer())) return null;
  return { server: t.server && fs.existsSync(t.server) ? t.server : server, args: t.args };
}

/** Seconds for a typical step of a coding task. */
export const seconds = (s: Speed) => 1500 / s.read + 200 / s.fresh + 100 / s.edit;

const quicker = (a: Speed, b: Speed): Speed => ({ read: Math.max(a.read, b.read), fresh: Math.max(a.fresh, b.fresh), edit: Math.max(a.edit, b.edit) });

/** What a user with Qwen4 on an 8 GB card had found by hand, three times as quick as the standard settings there. */
const FIXED = ["-ngl", "99", "-ncmoe", "999", "--moe-cache-mib", "1536", "--moe-cache-cpu-share", "0", "-lm", "none", "-ot", "per_layer_token_embd=CPU"];

/** Rounds of alternatives. The winner of one round is the starting point of the next. */
export function rounds(l: Layout | null, whole: boolean, threads = os.availableParallelism(), cuda?: string, more: { locked?: string[] | null; image?: boolean; layouts?: Trial[]; helper?: string | null; adding?: (more: string[]) => Trial["build"] } = {}): Trial[][] {
  const guess: Trial[] = [{ name: "reusing text from the conversation", args: ["--spec-type", "ngram-map-k"] }, { name: "reusing longer text", args: ["--spec-default"] }];
  if (l?.mtp) guess.push({ name: "the model's own guesses", args: ["--spec-type", "draft-mtp"] }, { name: "both kinds of guesses", args: ["--spec-type", "draft-mtp,ngram-mod"] });
  const cache = "--moe-cache-fit", experts = !whole && !!l?.experts; // it picks batches and threads itself
  const out: Trial[][] = [guess];
  if (l?.mtp) out.push([{ name: "shorter guesses", args: ["--spec-draft-n-max", "1"], needs: "draft-mtp" }, { name: "longer guesses", args: ["--spec-draft-n-max", "6"], needs: "draft-mtp" }]);
  out.push([{ name: "larger batches", args: ["-ub", "1024"], unless: cache }, { name: "the largest batches", args: ["-ub", "2048"], unless: cache }]);
  if (experts) out.unshift([{ name: "keeping busy experts on the graphics card", args: [cache], unless: cache }, { name: "all layers on the graphics card, with a fixed expert cache", args: FIXED, unless: "-ncmoe" }], [{ name: "sharing the experts with the processor", args: ["--moe-cache-cpu-share", "0.5"], needs: cache }]);
  if (experts && cuda && more.locked) out.splice(1, 0, [{ name: "locking the experts in memory", args: more.locked, needs: cache }]);
  if (!whole && more.image) out.push([{ name: "reading pictures on the processor", args: ["--no-mmproj-offload"] }]);
  if (!whole) out.push([{ name: "using more of the graphics memory", args: ["--fit-target", "512"] }]);
  if (cuda) out.unshift([{ name: "the engine made for NVIDIA cards", args: [], server: cuda }, ...(experts ? [{ name: "the NVIDIA engine with busy experts on the card", args: [cache], server: cuda }] : [])]);
  if (experts && more.layouts?.length) {
    const own: Trial[] = more.layouts.map((t) => ({ ...t, server: cuda })), kinds = "draft-dflash2";
    const image: Trial[][] = more.image ? [[{ name: "reading pictures on the processor", args: [], build: more.adding?.(["--no-mmproj-offload"]) }]] : [];
    if (!more.helper) return [own, ...image, guess.slice(0, 2).map((t) => ({ ...t, unless: GUESS[1] }))];
    return [own.filter((t) => !t.args.includes(GUESS[1]!)), ...image, [{ name: "a helper model that guesses ahead", args: [], build: more.adding?.(helper.flags(more.helper)) }],
      [{ name: "longer guesses", args: ["--spec-draft-n-max", "5"], needs: kinds }], [{ name: "also reusing text from the conversation", args: [], build: (from) => from.map((x) => (x === kinds ? `${kinds},ngram-mod` : x)), needs: kinds }]];
  }
  if (whole) return out; // the rest is about the part that runs on the processor
  const counts = [...new Set([Math.floor(threads / 2), threads - 2])].filter((n) => n >= 2);
  out.push(counts.map((n) => ({ name: `${n} processor threads`, args: ["-t", String(n)], unless: cache })));
  return out;
}

const SAMPLE = `export class Basket {
  constructor(store) { this.store = store; this.lines = new Map(); }
  add(id, count = 1) {
    const product = this.store.find(id);
    if (!product) throw new Error("unknown product " + id);
    const line = this.lines.get(id) ?? { product, count: 0 };
    line.count += count;
    this.lines.set(id, line);
    return line.count;
  }
  remove(id, count = 1) {
    const line = this.lines.get(id);
    if (!line) return 0;
    line.count = Math.max(0, line.count - count);
    if (line.count === 0) this.lines.delete(id);
    return line.count;
  }
  total(rate = 0) {
    let sum = 0;
    for (const { product, count } of this.lines.values()) sum += product.price * count;
    return Math.round(sum * (1 + rate));
  }
}
`;
const other = Array.from({ length: 24 }, (_, i) => `export function step${i}(input, options = {}) {\n  const limit = options.limit ?? ${i * 7 + 3};\n  return input.filter((x) => x.value > limit).map((x) => x.value * ${i + 2});\n}\n`).join("\n");
const PROMPTS = {
  edit: `// steps.js\n${other}\n// basket.js\n${SAMPLE}\n// basket.js again, unchanged except that the class is now called Cart\nexport class Cart {\n`,
  fresh: `// A binary search tree in JavaScript with insert, remove, find, a depth method and an in-order iterator.\n// Every method has a short comment.\nexport class Tree {\n`,
  prose: "A letter to a friend who asked why the sky is blue and why sunsets are red, in plain words and without formulas.\n\nDear Sam,\n\n",
};

async function time(signal: AbortSignal): Promise<Speed> {
  const ask = async (prompt: string, n: number) => {
    const res = await fetch(`http://127.0.0.1:${LOCAL_PORT}/completion`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt, n_predict: n, temperature: 1, top_k: 20, top_p: 0.95, seed: 7, ignore_eos: true, cache_prompt: false }), signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const t = ((await res.json()) as any).timings;
    if (!(t?.predicted_per_second > 0 && t.prompt_per_second > 0)) throw new Error("no timings");
    return t;
  };
  await ask("// warm up\n", 32); // an expert cache fills during the first replies
  const edit = await ask(PROMPTS.edit, 128), code = await ask(PROMPTS.fresh, 96), prose = await ask(PROMPTS.prose, 96);
  // Guesses are right more often in code than in prose, so new text is some of both.
  return { read: edit.prompt_per_second, edit: edit.predicted_per_second, fresh: 2 / (1 / code.predicted_per_second + 1 / prose.predicted_per_second), left: await cardLeft() };
}

export interface TuneOptions { signal: AbortSignal; progress?: (text: string) => void; limit?: number; budgetMs?: number; /** compare with this build too */ cuda?: string; /** for tests */ free?: Free; trial?: (args: string[], signal: AbortSignal, server: string) => Promise<Speed> }

const trials = (m: LocalModel, ready: Ready, stop: AbortSignal) => async (args: string[], signal: AbortSignal, server: string) => {
  const command = launchArgs(server, m, ready.context, [...ready.kv, ...args]).full;
  try {
    await startServer({ engine: "local", profile: m.name, base: `http://127.0.0.1:${LOCAL_PORT}/v1`, command, signal: stop });
    return await time(signal);
  } finally { await stopServer(); }
};

/** Times a model once with and once without its helper model, and remembers the quicker. */
export async function tryHelper(server: string, m: LocalModel, file: string, o: TuneOptions): Promise<Tuned> {
  await stopServer();
  const had = modelSettings()[m.file]?.speed, known = had?.server === server ? had : undefined;
  let ready = await fit(server, m, o.limit, o.free);
  const trial = o.trial ?? trials(m, ready, o.signal), limited = () => AbortSignal.any([o.signal, AbortSignal.timeout(300_000)]), settings = () => (known ? safe(known.args, ready) : ready.args);
  const first = settings(), before = await trial(first, limited(), server);
  ready = learn(m, ready, first, before.left);
  const plain = settings(), args = adding(helper.flags(file), ready)(plain);
  const speed = await trial(args, limited(), server).catch(() => null);
  if (o.signal.aborted) throw new Error("Stopped. The settings were not changed.");
  const won = !!speed && seconds(speed) < seconds(before) * 0.97;
  const result: Tuned = { ...known, args: won ? args : plain, before, after: won ? speed : before, at: Date.now(), server, servers: known?.servers ?? [server], helper: true };
  saveSettings(m.file, { speed: result });
  return result;
}
/** The helper has still to be timed: a model it suits, on an NVIDIA card that cannot hold the model whole. */
export async function wantsHelper(server: string, m: LocalModel): Promise<boolean> {
  const won = modelSettings()[m.file]?.speed?.server;
  return !helperTimed(m) && (!won || won === server) && (await suitsHelper(server, m));
}
export const suitsHelper = async (server: string, m: LocalModel) => server === cudaServer() && helper.suits(await shape(server, m).catch(() => null));
export const helperTimed = (m: LocalModel) => !!modelSettings()[m.file]?.speed?.helper;

/** Times one model on two engines with the same settings and remembers the quicker. Under a minute for a small model. */
export async function race(first: string, second: string, m: LocalModel, o: TuneOptions): Promise<Tuned> {
  await stopServer();
  const ready = await fit(first, m, o.limit, o.free), trial = o.trial ?? trials(m, ready, o.signal), known = modelSettings()[m.file]?.speed?.args;
  const args = known ? safe(known, ready) : ready.args, limited = () => AbortSignal.any([o.signal, AbortSignal.timeout(180_000)]);
  const go = (server: string) => trial(args, limited(), server).catch(() => null), a = await go(first), b = o.signal.aborted ? null : await go(second);
  if (o.signal.aborted) throw new Error("Stopped. The settings were not changed.");
  const after = a && b ? (seconds(b) < seconds(a) ? b : a) : a ?? b;
  if (!after) throw new Error("Neither engine could be timed.");
  const result: Tuned = { args, before: a ?? after, after, at: Date.now(), server: after === b ? second : first, servers: [first, second] };
  saveSettings(m.file, { speed: result });
  return result;
}

/** Takes some minutes. Leaves no server running. Throws when stopped; nothing is saved then. */
export async function optimize(server: string, m: LocalModel, o: TuneOptions): Promise<Tuned> {
  await stopServer();
  let ready = await fit(server, m, o.limit, o.free);
  const trial = o.trial ?? trials(m, ready, o.signal), start = ready.args;
  const until = Date.now() + (o.budgetMs ?? 20 * 60_000), file = helper.suits(ready.layout) ? helper.ready() : null;
  const ways = () => rounds(ready.layout, ready.whole, undefined, o.cuda, { locked: ready.layout && locked(ready.layout, ready.free, ready.context), image: !!m.mmproj, layouts: ready.layout?.experts && !ready.whole && ready.free.vram && (o.cuda || server === cudaServer()) ? layouts(ready.layout, ready.free, ready.context) : undefined, adding: (more) => adding(more, ready), helper: file });
  let plan = ways();
  const total = plan.flat().length + 2;
  let step = 1;
  const say = (text: string) => o.progress?.(`Optimizing ${m.name}, test ${step} of ${total}: ${text}`);
  say("the standard settings");
  const limited = () => AbortSignal.any([o.signal, AbortSignal.timeout(Math.max(30_000, until - Date.now()))]);
  const first = await trial(start, limited(), server);
  let best = { args: start, speed: first, server };
  ready = learn(m, ready, start, first.left);
  plan = ways();
  for (const round of plan) {
    const from = best;
    for (const t of round) {
      step++;
      if (Date.now() > until || (t.needs && !from.args.some((a) => a.includes(t.needs!))) || (t.unless && from.args.includes(t.unless))) continue;
      say(t.name);
      const args = t.build ? t.build(from.args) : t.instead ? t.args : [...from.args, ...t.args], on = t.server ?? from.server;
      if (on === server && args.join() === start.join()) continue; // timed already
      try {
        let speed = await trial(args, limited(), on);
        // Other programs and heat make single timings unreliable, so a close result is timed again.
        const ratio = seconds(speed) / seconds(best.speed);
        if (ratio > 0.9 && ratio < 1.25) speed = quicker(speed, await trial(args, limited(), on));
        if (seconds(speed) < seconds(best.speed) * 0.95) best = { args, speed, server: on };
      } catch { if (o.signal.aborted) throw new Error("Stopped. The settings were not changed."); } // not supported, or too little memory
    }
  }
  let before = first;
  if (best.args.length || best.server !== server) {
    step = total;
    say("comparing the winner with the standard settings again");
    before = quicker(first, await trial(start, o.signal, server));
    best.speed = quicker(best.speed, await trial(best.args, o.signal, best.server));
    if (seconds(best.speed) > seconds(before) * 0.97) best = { args: start, speed: before, server };
  }
  if (o.signal.aborted) throw new Error("Stopped. The settings were not changed.");
  const result = { args: best.args, before, after: best.speed, at: Date.now(), server: best.server, servers: [server, ...(o.cuda ? [o.cuda] : [])], trials: TRIALS, ...(file ? { helper: true } : {}) };
  saveSettings(m.file, { speed: result });
  return result;
}

export function summary(t: Tuned): string {
  const changed = !!t.server && t.server !== t.servers?.[0];
  if (!changed && seconds(t.before) / seconds(t.after) < 1.03) return `The standard settings are already the quickest: ${t.after.fresh.toFixed(1)} tokens/s for new text.`;
  const part = (what: string, a: number, b: number) => `${what} ${a.toFixed(a < 100 ? 1 : 0)} → ${b.toFixed(b < 100 ? 1 : 0)}`;
  return `${changed ? "The engine made for NVIDIA cards is quicker and is now used. " : ""}A typical step is ${(seconds(t.before) / seconds(t.after)).toFixed(1)} times as fast. Tokens/s: ${[part("reading", t.before.read, t.after.read), part("new text", t.before.fresh, t.after.fresh), part("edits", t.before.edit, t.after.edit)].join(", ")}.`;
}
