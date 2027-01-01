/**
 * Fits a model to this computer. The context size follows the memory that is free right now, at every load.
 * `optimize` times llama.cpp settings on the real model and keeps what is quicker. It only tries settings
 * that leave the answers as good as before. The context may be kept in 8 bits, which changes them very little.
 */
import fs from "node:fs";
import os from "node:os";
import { readLayout, type Layout } from "./gguf";
import { freeNow, type Free } from "./hardware";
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
const SHAPE = 2;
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

/** What to make room for. `cache` in MiB, or Infinity: all experts stay in memory and the cache gets what is free. */
export interface Want { cache?: number; /** tokens read at once */ batch?: number; /** bytes for something else */ spare?: number }
/**
 * What to use before `optimize` has run. On an NVIDIA card this is what a user with Qwen4 on an 8 GB card had found by
 * hand, and reported as several times quicker: every layer on the card, the experts of as many as do not fit in memory,
 * and a cache on the card for the busy ones, with nothing worked out by the processor. Batches of 2048 come from two
 * published tests on 8 GB cards: experts are copied once per batch, so a prompt is read twice as fast as with 512.
 */
export function usual(l: Layout, whole: boolean, free: Free, cuda: boolean, context = USUAL, want: Want = {}): string[] {
  if (whole) return free.vram ? ON_CARD : []; // or llama.cpp may still move layers off it
  const layers = l.layers;
  if (!cuda || !l.experts || !layers) return [];
  const each = l.experts / layers, all = want.cache === Infinity;
  const plans = (want.batch ? [want.batch] : [2048, 512]).flatMap((batch) => {
    const buffers = (batch > 1024 ? 1.7 : 1.2) * GiB; // and what Windows wants to keep; past the card's end everything crawls
    const room = free.vram - (l.resident - l.experts) - l.perToken * context - l.window - buffers - (want.spare ?? 0);
    const cache = all ? Math.floor(room / MiB / 64) * 64 : want.cache ?? 1536, left = all ? 0 : room - cache * MiB;
    return left < 0 || cache < 512 ? [] : [{ batch, cache, away: Math.max(0, layers - Math.floor(left / each)) }];
  });
  const held = (p: { away: number }, spare = 0) => p.away * each + spare <= free.memory;
  const p = plans.find((x) => held(x, GiB)) ?? plans.findLast((x) => held(x)) ?? plans[0]; // with memory short, rather the one that keeps less there
  if (!p) return []; // too tight for this: llama.cpp works it out
  return [...ON_CARD, "-ncmoe", String(p.away), "--moe-cache-mib", String(p.cache), "--moe-cache-cpu-share", "0", ...(p.batch === 512 ? [] : ["-ub", String(p.batch)]), ...(held(p) ? ["-lm", "none"] : []), ...(l.lazy ? ["-ot", "per_layer_token_embd=CPU"] : [])];
}
const MiB = 1024 ** 2;
/** The model's own guesses need a context and a layer of their own. Without room for them they make it slower. */
const GUESS = ["--spec-type", "draft-mtp,ngram-mod", "--spec-draft-n-max", "3"];
const guessing = (l: Layout, context: number) => 16384 * context + l.experts / (l.layers || 1) + 0.2 * GiB;
/** Ways to share an NVIDIA card between layers, cache and batches, for `optimize` to time. Each replaces the others. */
export function layouts(l: Layout, free: Free, context: number): Trial[] {
  const of = (want?: Want) => usual(l, false, free, true, context, want);
  const out: Trial[] = [
    { name: "all layers on the card, with a cache for busy experts", args: of() },
    { name: "smaller batches, with more experts on the card", args: of({ batch: 512 }) },
    { name: "the largest cache for busy experts", args: of({ cache: Infinity }) },
    { name: "a cache sized by llama.cpp", args: [...ON_CARD, "-cmoe", "--moe-cache-fit", "--fit-target", "512"] }, // any -ot or -ncmoe would switch this off
  ];
  const guess = of({ cache: 1024, batch: 512, spare: guessing(l, context) });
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
  if (!r.layout || !(args.includes("-lm") || args.includes("--moe-cache-mib"))) return args;
  if (args.includes("--moe-cache-mib") && args.includes("-ncmoe")) return refit(args, r, r.layout);
  const n = Number(args[args.indexOf("-ncmoe") + 1]), share = args.includes("-ncmoe") && r.layout.layers ? Math.min(1, n / r.layout.layers) : 1;
  return r.layout.experts * share <= r.free.memory + GiB / 2 ? args : r.args;
}

/** The same split of the card, for what is free now. Other programs may hold more of it than when it was timed. */
function refit(args: string[], r: Ready, l: Layout): string[] {
  const at = (flag: string) => args.lastIndexOf(flag) + 1, value = (flag: string) => (at(flag) ? Number(args[at(flag)]) : undefined);
  const away = value("-ncmoe")!, cache = value("--moe-cache-mib")!, all = away >= (l.layers ?? Infinity);
  const now = usual(l, false, r.free, true, r.context, { batch: value("-ub") ?? 512, cache: all ? Infinity : cache, spare: args.some((a) => a.includes("draft-mtp")) ? guessing(l, r.context) : 0 });
  if (!now.length) return r.args;
  const out = [...args];
  if (all) out[at("--moe-cache-mib")] = String(Math.min(cache, Number(now[now.indexOf("--moe-cache-mib") + 1])));
  else out[at("-ncmoe")] = String(Math.max(away, Number(now[now.indexOf("-ncmoe") + 1])));
  const lm = at("-lm");
  if (lm && !now.includes("-lm")) out.splice(lm - 1, 2); // no longer enough memory to hold them
  return out;
}

export interface Ready { context: number; note: string; whole: boolean; layout: Layout | null; args: string[]; free: Free; /** how the context is stored */ kv: string[] }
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
    const size = (n: number) => `${(Math.max(0, n) / GiB).toFixed(1)} GB`;
    const had = `${f.vram ? `${size(f.vram)} of graphics memory and ` : ""}${size(f.memory)} of memory`;
    const need = estimate(l, f, context).needs, whole = need + (l.experts ? 0 : SPARED) <= f.vram, smaller = l.resident + l.lazy - (need - f.vram - f.memory);
    const slow = `This model needs about ${size(need)} of memory and ${size(f.vram + f.memory)} is free, so parts of it are read from disk again and again, which is slow. Close other programs${smaller > l.lazy + GiB ? `, or choose a variant of at most ${size(smaller)} under Find models` : ""}. Context: ${Math.round(context / 1024)}k.`;
    return { context, layout: l, whole, args: usual(l, whole, f, server === cudaServer(), context), free: f, kv, note: tight ? slow : `Context: ${Math.round(context / 1024)}k, from ${had} free for the model.` };
  } catch {
    return { context: Math.min(modelSettings()[m.file]?.context ?? USUAL, limit), note: "", whole: false, layout: null, args: [], free: { vram: 0, memory: 0 }, kv: [] }; // an unusual file: llama.cpp may still read it
  }
}

// ---- speed

/** Tokens per second: reading, writing new code, and writing code that is largely in the conversation already. */
export interface Speed { read: number; fresh: number; edit: number }
export interface Tuned { args: string[]; before: Speed; after: Speed; at: number; /** the llama.cpp that won, and all that were compared */ server?: string; servers?: string[]; /** which set of trials was run */ trials?: number }
/** Raise this when `rounds` gains trials worth repeating the work for. */
const TRIALS = 5;
export const upToDate = (m: LocalModel, server: string) => !!settled(m, server) && modelSettings()[m.file]!.speed!.trials === TRIALS;
/** `needs` and `unless` name a setting that must or must not be in use already. */
export interface Trial { name: string; args: string[]; server?: string; needs?: string; unless?: string; /** use `args` in place of the settings so far */ instead?: boolean }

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
export function rounds(l: Layout | null, whole: boolean, threads = os.availableParallelism(), cuda?: string, more: { locked?: string[] | null; image?: boolean; layouts?: Trial[] } = {}): Trial[][] {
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
  if (experts && more.layouts?.length) return [more.layouts.map((t) => ({ ...t, server: cuda })), guess.slice(0, 2).map((t) => ({ ...t, unless: GUESS[1] })), ...(more.image ? [[{ name: "reading pictures on the processor", args: ["--no-mmproj-offload"] }]] : [])];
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
};

async function time(signal: AbortSignal): Promise<Speed> {
  const ask = async (prompt: string, n: number) => {
    const res = await fetch(`http://127.0.0.1:${LOCAL_PORT}/completion`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt, n_predict: n, temperature: 0, ignore_eos: true, cache_prompt: false }), signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const t = ((await res.json()) as any).timings;
    if (!(t?.predicted_per_second > 0 && t.prompt_per_second > 0)) throw new Error("no timings");
    return t;
  };
  await ask("// warm up\n", 32); // an expert cache fills during the first replies
  const edit = await ask(PROMPTS.edit, 128), fresh = await ask(PROMPTS.fresh, 128);
  return { read: edit.prompt_per_second, edit: edit.predicted_per_second, fresh: fresh.predicted_per_second };
}

export interface TuneOptions { signal: AbortSignal; progress?: (text: string) => void; limit?: number; budgetMs?: number; /** compare with this build too */ cuda?: string; /** for tests */ free?: Free; trial?: (args: string[], signal: AbortSignal, server: string) => Promise<Speed> }

const trials = (m: LocalModel, ready: Ready, stop: AbortSignal) => async (args: string[], signal: AbortSignal, server: string) => {
  const command = launchArgs(server, m, ready.context, [...ready.kv, ...args]).full;
  try {
    await startServer({ engine: "local", profile: m.name, base: `http://127.0.0.1:${LOCAL_PORT}/v1`, command, signal: stop });
    return await time(signal);
  } finally { await stopServer(); }
};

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
  const ready = await fit(server, m, o.limit, o.free), trial = o.trial ?? trials(m, ready, o.signal);
  const until = Date.now() + (o.budgetMs ?? 20 * 60_000), plan = rounds(ready.layout, ready.whole, undefined, o.cuda, { locked: ready.layout && locked(ready.layout, ready.free, ready.context), image: !!m.mmproj, layouts: ready.layout?.experts && !ready.whole && ready.free.vram && (o.cuda || server === cudaServer()) ? layouts(ready.layout, ready.free, ready.context) : undefined }), total = plan.flat().length + 2;
  let step = 1;
  const say = (text: string) => o.progress?.(`Optimizing ${m.name}, test ${step} of ${total}: ${text}`);
  say("the standard settings");
  const limited = () => AbortSignal.any([o.signal, AbortSignal.timeout(Math.max(30_000, until - Date.now()))]);
  const first = await trial(ready.args, limited(), server);
  let best = { args: ready.args, speed: first, server };
  for (const round of plan) {
    const from = best;
    for (const t of round) {
      step++;
      if (Date.now() > until || (t.needs && !from.args.some((a) => a.includes(t.needs!))) || (t.unless && from.args.includes(t.unless))) continue;
      say(t.name);
      const args = t.instead ? t.args : [...from.args, ...t.args], on = t.server ?? from.server;
      if (on === server && args.join() === ready.args.join()) continue; // timed already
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
    before = quicker(first, await trial(ready.args, o.signal, server));
    best.speed = quicker(best.speed, await trial(best.args, o.signal, best.server));
    if (seconds(best.speed) > seconds(before) * 0.97) best = { args: ready.args, speed: before, server };
  }
  if (o.signal.aborted) throw new Error("Stopped. The settings were not changed.");
  const result = { args: best.args, before, after: best.speed, at: Date.now(), server: best.server, servers: [server, ...(o.cuda ? [o.cuda] : [])], trials: TRIALS };
  saveSettings(m.file, { speed: result });
  return result;
}

export function summary(t: Tuned): string {
  const changed = !!t.server && t.server !== t.servers?.[0];
  if (!changed && seconds(t.before) / seconds(t.after) < 1.03) return `The standard settings are already the quickest: ${t.after.fresh.toFixed(1)} tokens/s for new code.`;
  const part = (what: string, a: number, b: number) => `${what} ${a.toFixed(a < 100 ? 1 : 0)} → ${b.toFixed(b < 100 ? 1 : 0)}`;
  return `${changed ? "The engine made for NVIDIA cards is quicker and is now used. " : ""}A typical step is ${(seconds(t.before) / seconds(t.after)).toFixed(1)} times as fast. Tokens/s: ${[part("reading", t.before.read, t.after.read), part("new code", t.before.fresh, t.after.fresh), part("edits", t.before.edit, t.after.edit)].join(", ")}.`;
}
