/**
 * Fits a model to this computer. The context size follows the memory that is free right now, at every load.
 * `optimize` times llama.cpp settings on the real model and keeps what is quicker. It only tries settings
 * that leave the answers as good as before: no smaller number formats for the context, for example.
 */
import fs from "node:fs";
import os from "node:os";
import { readLayout, type Layout } from "./gguf";
import { freeNow, type Free } from "./hardware";
import { estimate, measured } from "./hub";
import { startServer, stopServer } from "./launcher";
import { launchArgs, LOCAL_PORT, modelSettings, saveSettings, type LocalModel } from "./models";

const GiB = 1024 ** 3, STEP = 4096;
/** Under this an agent keeps having to summarise, so it is used even when memory is short. */
const SMALL = 16384, USUAL = 32768, MOST = 131072;

/** The largest context that fits in `free` without making replies over 10% slower than the usual size does. */
export function chooseContext(l: Layout, free: Free, limit = Infinity): { context: number; tight: boolean } {
  const top = Math.min(l.context, MOST, limit);
  const at = (c: number) => estimate(l, free, c), fits = (c: number) => at(c).needs <= free.vram + free.memory;
  const sizes = [top];
  for (let c = Math.ceil(top / STEP) * STEP - STEP; c >= SMALL; c -= STEP) sizes.push(c);
  const fitting = sizes.filter(fits);
  if (!fitting.length) return { context: Math.min(SMALL, top), tight: true };
  const usual = at(Math.min(USUAL, fitting[0]!)).speed;
  return { context: fitting.find((c) => at(c).speed >= usual * 0.9)!, tight: false };
}

/** How the file uses memory. Reading and measuring take a few seconds, so the answer is kept. */
async function shape(server: string, m: LocalModel): Promise<Layout> {
  const saved = modelSettings()[m.file]?.shape;
  if (saved?.bytes === m.bytes) return saved.layout;
  const n = Number(m.file.match(/-00001-of-(\d{5})\.gguf$/i)?.[1] ?? 1);
  const files = Array.from({ length: n }, (_, i) => m.file.replace(/-00001-of-(?=\d{5}\.gguf$)/i, `-${String(i + 1).padStart(5, "0")}-of-`));
  const open = ((file: string) => Promise.resolve(new Response(Bun.file(file).stream()))) as unknown as typeof fetch;
  const plain = await readLayout(files.map((f) => ({ url: f, bytes: fs.statSync(f).size })), open);
  const layout = (await measured(server, m.file, plain)) ?? plain;
  saveSettings(m.file, { shape: { bytes: m.bytes, layout } });
  return layout;
}

export interface Ready { context: number; note: string; whole: boolean; layout: Layout | null }
/** Call this while no model is loaded, or its memory counts as taken. */
export async function fit(server: string, m: LocalModel, limit = Infinity, free?: Free): Promise<Ready> {
  try {
    const l = await shape(server, m), f = { ...(free ?? (await freeNow(server))) };
    const image = m.mmproj ? fs.statSync(m.mmproj).size * 1.2 : 0;
    if (f.vram > image) f.vram -= image; else f.memory -= image;
    const { context, tight } = chooseContext(l, f, limit);
    const size = (n: number) => `${(Math.max(0, n) / GiB).toFixed(1)} GB`;
    const had = `${f.vram ? `${size(f.vram)} of graphics memory and ` : ""}${size(f.memory)} of memory`;
    return { context, layout: l, whole: estimate(l, f, context).needs <= f.vram, note: tight ? `Little memory is free, so this model may be slow. Close other programs and load it again. Context: ${Math.round(context / 1024)}k.` : `Context: ${Math.round(context / 1024)}k, from ${had} free for the model.` };
  } catch {
    return { context: Math.min(modelSettings()[m.file]?.context ?? USUAL, limit), note: "", whole: false, layout: null }; // an unusual file: llama.cpp may still read it
  }
}

// ---- speed

/** Tokens per second: reading, writing new code, and writing code that is largely in the conversation already. */
export interface Speed { read: number; fresh: number; edit: number }
export interface Tuned { args: string[]; before: Speed; after: Speed; at: number }
export interface Trial { name: string; args: string[] }

/** Seconds for a typical step of a coding task. */
export const seconds = (s: Speed) => 1500 / s.read + 200 / s.fresh + 100 / s.edit;

const quicker = (a: Speed, b: Speed): Speed => ({ read: Math.max(a.read, b.read), fresh: Math.max(a.fresh, b.fresh), edit: Math.max(a.edit, b.edit) });

/** Rounds of alternatives. The winner of one round is the starting point of the next. */
export function rounds(l: Layout | null, whole: boolean, threads = os.availableParallelism()): Trial[][] {
  const guess: Trial[] = [{ name: "reusing text from the conversation", args: ["--spec-type", "ngram-map-k"] }, { name: "reusing longer text", args: ["--spec-default"] }];
  if (l?.mtp) guess.push({ name: "the model's own guesses", args: ["--spec-type", "draft-mtp"] });
  const out = [guess, [{ name: "larger batches", args: ["-ub", "1024"] }, { name: "the largest batches", args: ["-ub", "2048"] }]];
  if (whole) return out; // the rest is about the part that runs on the processor
  if (l?.experts) out.unshift([{ name: "keeping busy experts on the graphics card", args: ["--moe-cache-fit"] }]);
  const counts = [...new Set([Math.floor(threads / 2), threads - 2])].filter((n) => n >= 2);
  out.push(counts.map((n) => ({ name: `${n} processor threads`, args: ["-t", String(n)] })));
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
  await ask("// warm up\n", 8);
  const edit = await ask(PROMPTS.edit, 128), fresh = await ask(PROMPTS.fresh, 128);
  return { read: edit.prompt_per_second, edit: edit.predicted_per_second, fresh: fresh.predicted_per_second };
}

export interface TuneOptions { signal: AbortSignal; progress?: (text: string) => void; limit?: number; budgetMs?: number; /** for tests */ trial?: (args: string[], signal: AbortSignal) => Promise<Speed> }

/** Takes some minutes. Leaves no server running. Throws when stopped; nothing is saved then. */
export async function optimize(server: string, m: LocalModel, o: TuneOptions): Promise<Tuned> {
  await stopServer();
  const ready = await fit(server, m, o.limit);
  const trial = o.trial ?? (async (args: string[], signal: AbortSignal) => {
    const command = launchArgs(server, m, ready.context, args).full;
    try {
      await startServer({ engine: "local", profile: m.name, base: `http://127.0.0.1:${LOCAL_PORT}/v1`, command, signal: o.signal });
      return await time(signal);
    } finally { await stopServer(); }
  });
  const until = Date.now() + (o.budgetMs ?? 12 * 60_000), plan = rounds(ready.layout, ready.whole), total = plan.flat().length + 2;
  let step = 1;
  const say = (text: string) => o.progress?.(`Optimizing ${m.name}, test ${step} of ${total}: ${text}`);
  say("the standard settings");
  const first = await trial([], o.signal);
  let best = { args: [] as string[], speed: first };
  for (const round of plan) {
    const from = best.args;
    for (const t of round) {
      step++;
      if (Date.now() > until) continue;
      say(t.name);
      const args = [...from, ...t.args];
      try {
        const limited = () => AbortSignal.any([o.signal, AbortSignal.timeout(Math.max(30_000, until - Date.now()))]);
        let speed = await trial(args, limited());
        // Other programs and heat make single timings unreliable, so a close result is timed again.
        const ratio = seconds(speed) / seconds(best.speed);
        if (ratio > 0.9 && ratio < 1.25) speed = quicker(speed, await trial(args, limited()));
        if (seconds(speed) < seconds(best.speed) * 0.95) best = { args, speed };
      } catch { if (o.signal.aborted) throw new Error("Stopped. The settings were not changed."); } // not supported, or too little memory
    }
  }
  let before = first;
  if (best.args.length) {
    step = total;
    say("comparing the winner with the standard settings again");
    before = quicker(first, await trial([], o.signal));
    best.speed = quicker(best.speed, await trial(best.args, o.signal));
    if (seconds(best.speed) > seconds(before) * 0.97) best = { args: [], speed: before };
  }
  if (o.signal.aborted) throw new Error("Stopped. The settings were not changed.");
  const result = { args: best.args, before, after: best.speed, at: Date.now() };
  saveSettings(m.file, { speed: result });
  return result;
}

export function summary(t: Tuned): string {
  if (!t.args.length) return `The standard settings are already the quickest: ${t.after.fresh.toFixed(1)} tokens/s for new code.`;
  const part = (what: string, a: number, b: number) => `${what} ${a.toFixed(a < 100 ? 1 : 0)} → ${b.toFixed(b < 100 ? 1 : 0)}`;
  return `A typical step is ${(seconds(t.before) / seconds(t.after)).toFixed(1)} times as fast. Tokens/s: ${[part("reading", t.before.read, t.after.read), part("new code", t.before.fresh, t.after.fresh), part("edits", t.before.edit, t.after.edit)].join(", ")}.`;
}
