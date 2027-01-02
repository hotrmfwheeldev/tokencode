import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Layout } from "../src/gguf";
import { judgeFree } from "../src/hardware";
import { launchArgs, modelSettings, saveSettings } from "../src/models";
import { parseNvidia } from "../src/hardware";
import { missing, suits } from "../src/cuda";
import { cudaDir, cudaReady, cudaServer, findLlamaServer } from "../src/models";
import { chooseContext, contextSize, weigh, fit, layouts, locked, optimize, others, helperTimed, race, rounds, safe, settled, summary, tryHelper, upToDate, usual, type Speed } from "../src/tune";
import { seatsFor, whyAlone } from "../src/swarm";
import * as helper from "../src/helper";

const GiB = 1024 ** 3;
const moe: Layout = { arch: "x", context: 262144, resident: 11 * GiB, experts: 9.5 * GiB, active: 1 / 16, lazy: 0, bits: 2.5, perToken: 60_000, window: 0, passes: 1 };
const dense: Layout = { ...moe, resident: 5 * GiB, experts: 0, active: 1, perToken: 120_000 };
const free = (vram: number, memory: number) => ({ vram: vram * GiB, memory: memory * GiB });
let home: string, before: string | undefined;
beforeAll(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode tune ")); before = process.env.TOKENCODE_HOME; process.env.TOKENCODE_HOME = home; });
afterAll(() => { if (before === undefined) delete process.env.TOKENCODE_HOME; else process.env.TOKENCODE_HOME = before; fs.rmSync(home, { recursive: true, force: true }); });

test("context follows the free memory", () => {
  const sizes = [[6.8, 9], [6.8, 6], [3, 9]].map(([v, m]) => chooseContext(moe, free(v!, m!)).context);
  expect(sizes[0]).toBeGreaterThanOrEqual(32768);
  expect(sizes[1]).toBeLessThanOrEqual(sizes[0]!);
  expect(sizes[2]).toBeLessThan(sizes[0]!);
  expect(chooseContext(moe, free(20, 30)).context).toBe(131072);
  expect(chooseContext(moe, free(6, 30)).context).toBe(49152); // the rest of the card is for the expert cache
  expect(chooseContext(moe, free(2, 4))).toEqual({ context: 16384, tight: true });
});
test("context stops growing when it would push a dense model off the card", () => {
  const roomy = chooseContext(dense, free(6.8, 20)).context;
  expect(roomy).toBeLessThan(65536); // 131072 fits in memory, but would be much slower
  expect(chooseContext(dense, free(24, 20)).context).toBe(131072);
});
test("a small model stays on the card whole, with the gigabyte that llama.cpp wants free", () => {
  const dory: Layout = { ...dense, resident: 2.5 * GiB, perToken: 36864, passes: 1.46 };
  for (const v of [5, 6, 7, 7.6]) {
    const { context } = chooseContext(dory, free(v, 9));
    expect(context).toBeGreaterThanOrEqual(32768);
    if (v >= 6) expect(dory.resident + context * dory.perToken + 1.3 * GiB).toBeLessThanOrEqual(v * GiB);
  }
});
test("your own limit and a model's own limit hold", () => {
  expect(chooseContext(moe, free(20, 30), 20000).context).toBe(20000);
  expect(chooseContext({ ...moe, context: 8192 }, free(20, 30)).context).toBe(8192);
});

test("free memory: the lower number counts, and built-in graphics do not", () => {
  const list = "Available devices:\n  Vulkan0: NVIDIA GeForce RTX 4060 Laptop GPU (8188 MiB, 7900 MiB free)\n  Vulkan1: Intel(R) UHD Graphics (8000 MiB, 7900 MiB free)\n";
  const f = judgeFree(list, "NVIDIA GeForce RTX 4060 Laptop GPU, 6144\n", 10 * GiB);
  expect(f).toEqual({ vram: 5 * GiB, memory: 8 * GiB });
  expect(judgeFree(list, "", 10 * GiB).vram).toBe((7900 - 1024) * 1024 ** 2);
  expect(judgeFree("", "", GiB)).toEqual({ vram: 0, memory: 0 });
  expect(judgeFree("  MTL0: Apple M4 (12000 MiB, 11000 MiB free)\n", "", 10 * GiB)).toEqual({ vram: 8 * GiB, memory: 0 });
});

test("experts and threads are only tried when part of the model runs on the processor", () => {
  const args = (whole: boolean, l = moe) => rounds(l, whole, 16).flat().map((t) => t.args[0]);
  expect(args(true)).not.toContain("-t");
  expect(args(false)).toContain("--moe-cache-fit");
  expect(args(false, dense)).not.toContain("--moe-cache-fit");
  expect(rounds({ ...moe, mtp: true }, true).flat().some((t) => t.args.includes("draft-mtp"))).toBe(true);
});

const model = { name: "m", file: "/nowhere/m.gguf", bytes: 1 };
const go = (trial: (a: string[]) => Speed, signal = new AbortController().signal) => optimize("/nowhere/llama-server", model, { signal, trial: async (a) => trial(a) });
const base: Speed = { read: 300, fresh: 20, edit: 20 };
test("keeps what is quicker, skips what fails, and remembers it beside other settings", async () => {
  saveSettings(model.file, { context: 20480 });
  const r = await go((a) => {
    if (a.includes("2048")) throw new Error("out of memory");
    return { ...base, edit: a.includes("ngram-map-k") ? 80 : 20, read: a.includes("1024") ? 450 : 300 };
  });
  expect(r.args).toEqual(["--spec-type", "ngram-map-k", "-ub", "1024"]);
  expect(r.before).toEqual(base);
  expect(modelSettings()[model.file]).toMatchObject({ context: 20480, speed: { args: r.args } });
  expect(launchArgs("/s", model, 4096, r.args).full.slice(-4)).toEqual(r.args);
  expect(launchArgs("/s", model, 4096, r.args).minimal).not.toContain("-ub");
});
test("a slow start of the standard settings does not make a setting look good", async () => {
  let n = 0;
  const r = await go((a) => (a.length || n++ ? base : { read: 150, fresh: 10, edit: 10 }));
  expect(r.args).toEqual([]);
});
test("stopping changes nothing", async () => {
  const stop = new AbortController(), old = modelSettings()[model.file];
  await expect(go((a) => { if (a.length) { stop.abort(); throw new Error("x"); } return base; }, stop.signal)).rejects.toThrow("not changed");
  expect(modelSettings()[model.file]).toEqual(old);
});
test("a file that cannot be read still gets a context size", async () => {
  expect(await fit("/nowhere/llama-server", { ...model, file: "/nowhere/other.gguf" })).toMatchObject({ context: 32768, layout: null });
});

test("the NVIDIA engine is for cards from the GTX 900 to the RTX 40 series with a recent driver", () => {
  const card = (name: string, driver: string, arch: string) => suits(parseNvidia(`0, ${name}, 8188, ${driver}, ${arch}\n`));
  expect(card("NVIDIA GeForce RTX 4060 Laptop GPU", "621.01", "8.9")).toBe(true);
  expect(card("NVIDIA GeForce RTX 4060 Laptop GPU", "537.58", "8.9")).toBe(false);
  expect(card("NVIDIA GeForce RTX 5070", "621.01", "12.0")).toBe(false);
  expect(suits([])).toBe(false);
});
const MiB = 1024 ** 2, num = (a: string[], flag: string) => Number(a[a.indexOf(flag) + 1]);
// Qwen4 35B in 2 bits, as read from the real file
const each = [[8, 166], [16, 190], [4, 196], [4, 178], [8, 206]].flatMap(([n, size]) => Array<number>(n!).fill(size! * MiB));
const qwen4: Layout = { ...moe, arch: "qwen4exp", resident: 9419 * MiB, experts: 7512 * MiB, each, words: 273 * MiB, vocab: 248_320, guess: 464 * MiB, lazy: 10.7 * GiB, perToken: 13_350, layers: 40, mtp: true, scores: true };
const full = { ...free(6.8, 9), ram: 15.7 * GiB };
/** What the card then holds, by the numbers llama.cpp gave for this file. */
const work = (batch: number, context: number) => Math.max(0.228 * batch, batch * (0.15 + (1.5 * context) / MiB)) + (batch < 4096 ? 32 + (2048 * context) / MiB : 0);
const held = (a: string[], context: number) => (1634 + 70 + num(a, "--moe-cache-mib") + work(a.includes("-ub") ? num(a, "-ub") : 512, context)) * MiB + 13_350 * context + each.slice(num(a, "-ncmoe")).reduce((x, y) => x + y, 0);

test("before optimizing, an NVIDIA card is filled with experts, but never over its end", () => {
  for (const context of [32768, 98304]) for (const vram of [4.5, 6, 6.8]) {
    const a = usual(qwen4, false, { ...full, vram: vram * GiB }, true, context), left = (vram + 1) * GiB - held(a, context);
    expect(left).toBeGreaterThan(0.5 * GiB); // CUDA takes some of it
    expect(left).toBeLessThan(1.1 * GiB);
  }
  const args = usual(qwen4, false, full, true, 32768);
  expect(args.join(" ")).toMatch(/^-ngl 99 -fa on -ncmoe \d+ --moe-cache-mib \d+ --moe-cache-cpu-share 0 -ub 4096 -b 4096 -lm none --cache-ram 512 -ot per_layer_token_embd=CPU$/);
  expect(num(args, "--moe-cache-mib")).toBeGreaterThan(3500);
  const inMemory = (a: string[]) => each.slice(0, num(a, "-ncmoe")).reduce((x, y) => x + y, 0);
  expect(inMemory(args)).toBeLessThan(7.1 * GiB); // Windows locks no more than half of 15.7 GB
  expect(inMemory(usual(qwen4, false, { ...full, ram: 32 * GiB }, true, 32768))).toBe(7512 * MiB);
  const short = usual(qwen4, false, { ...full, memory: 5 * GiB }, true, 32768); // little memory: fewer experts there
  expect(inMemory(short)).toBeLessThan(5 * GiB);
  const tight = usual(qwen4, false, { ...full, memory: 3 * GiB }, true, 32768); // not enough to hold them: a second cache there
  expect(tight).not.toContain("-lm");
  expect(num(tight, "--moe-cache-host-mib")).toBe(2048); // what reading 4096 at once takes in memory is left free
  expect(usual(qwen4, false, { ...full, memory: 1 * GiB }, true, 32768)).not.toContain("--moe-cache-host-mib");
  expect(usual(qwen4, false, { ...full, vram: 1 * GiB }, true, 32768)).toEqual([]);
  expect(usual(qwen4, false, full, false)).toEqual([]);
  expect(usual(dense, true, free(24, 9), false)).toEqual(["-ngl", "99", "-fa", "on"]);
  expect(usual(dense, false, free(3, 12), true)).toEqual([]);
});
test("Qwen4 gets a large context, also when other programs hold the memory", async () => {
  const m = { ...model, file: "/nowhere/wide.gguf" }, cuda = path.join(cudaDir(), process.platform === "win32" ? "llama-server.exe" : "llama-server");
  fs.mkdirSync(cudaDir(), { recursive: true });
  for (const f of [cuda, cudaReady()]) fs.writeFileSync(f, "");
  // the 2-bit file one size up, with about 6 GB of 16 free: a user got 16k here, and a card that was half empty
  const larger = { ...qwen4, resident: (9419 + 1878) * MiB, experts: 9390 * MiB, each: each.map((x) => x * 1.25), perToken: 20_480, perTokenSmall: 13_350 };
  const at = (layout: Layout, vram: number, memory: number, limit = Infinity) => { saveSettings(m.file, { shape: { bytes: m.bytes, layout, v: 4 } }); return fit(cuda, m, limit, { ...full, vram: vram * GiB, memory: memory * GiB }); };
  const tight = await at(larger, 6.8, 3.9);
  expect(tight.context).toBeGreaterThanOrEqual(90_000);
  expect(tight.kv).toContain("q8_0");
  expect(tight.args).toContain("--moe-cache-host-mib");
  expect(tight.note).toMatch(/^Context: \d\dk\. Memory is short.* [12]\.\d GB more free/);
  expect((await at(larger, 6.8, 10)).note).toMatch(/^Context: \d\dk, from 6\.8 GB/);
  expect((await at(larger, 5, 3.9)).context).toBeGreaterThanOrEqual(49152);
  expect((await at(larger, 6.8, 3.9, 40_000)).context).toBe(40_000); // your own limit
  expect((await at(larger, 40, 20)).args).toEqual(["-ngl", "99", "-fa", "on"]); // a card that holds it whole
  fs.rmSync(cudaDir(), { recursive: true });
});
test("any context can be typed in, and is weighed before it is used", async () => {
  expect(["240k", "240", "240000", "1m", "0,5m", " 96 K ", "100000 tokens"].map(contextSize)).toEqual([245760, 245760, 239616, 1048576, 524288, 98304, 99328]);
  expect(["", "abc", "-4", "0", "1e9", "99999999999", "5 apples"].map(contextSize)).toEqual(Array(7).fill(null));
  const m = { ...model, file: "/nowhere/chosen.gguf" }, cuda = path.join(cudaDir(), process.platform === "win32" ? "llama-server.exe" : "llama-server"), K = 1024;
  fs.mkdirSync(cudaDir(), { recursive: true });
  for (const f of [cuda, cudaReady()]) fs.writeFileSync(f, "");
  const layout = { ...qwen4, perTokenSmall: 13_600, context: 1024 * K }, free = { ...full, vram: 6.8 * GiB, memory: 9.5 * GiB };
  const set = (wish?: number) => saveSettings(m.file, { shape: { bytes: m.bytes, layout, v: 4 }, wish }), at = async (wish: number | undefined, f = free, x: typeof m & { mmproj?: string } = m, limit = Infinity) => { set(wish); return fit(cuda, x, limit, f); };
  const auto = await at(undefined), long = await at(240 * K), most = await at(1024 * K);
  expect(auto.context).toBe(96 * K);
  expect(long.context).toBe(240 * K);
  expect(long.note).toMatch(/^Context: 240k, as you chose, from/);
  expect(num(long.args, "--moe-cache-mib")).toBeLessThan(num(auto.args, "--moe-cache-mib"));
  expect(num(long.args, "-ub")).toBe(1024); // its working memory grows with context and batch
  expect(most.context).toBeGreaterThan(240 * K);
  expect(most.context).toBeLessThan(400 * K);
  expect(most.note).toMatch(/^Context: \d+k, the most that fits right now of the 1024k you chose/);
  for (const r of [auto, long, most]) expect(held(r.args, r.context)).toBeLessThan((6.8 + 1 - 0.2) * GiB);
  expect((await at(240 * K, free, m, 50_000)).context).toBe(50_000); // the limit in the config stays above it
  // the part that reads pictures gives way first
  const image = path.join(cudaDir(), "mmproj.gguf"), seeing = { ...m, mmproj: image };
  fs.writeFileSync(image, "");
  fs.truncateSync(image, 900 * MiB);
  const both = await at(240 * K, free, seeing);
  expect(both.context).toBe(240 * K);
  expect(both.kv).toContain("--no-mmproj-offload");
  expect((await at(64 * K, free, seeing)).kv).not.toContain("--no-mmproj-offload");
  set();
  const say = async (text?: string, f = free) => (await weigh(cuda, m, Infinity, text ? contextSize(text)! : undefined, f)).verdict;
  expect(await say()).toBeUndefined();
  expect(await weigh(cuda, m, Infinity, undefined, free)).toMatchObject({ top: 1024 * K, auto: 96 * K, most: most.context, chosen: null });
  expect(await say("96k")).toMatchObject({ fits: true, level: "good" });
  expect(await say("240k")).toMatchObject({ fits: true, level: "slow", context: 240 * K });
  expect((await say("240k"))!.text).toMatch(/^Fits, and takes 3\.\d GB\. Writing would be about \d+% slower .* more than about 100k/);
  expect((await say("240k"))!.text).toContain("New text would be read about 50% slower"); // batches of 1024 instead of 4096
  expect((await say("96k"))!.text).not.toContain("slower");
  expect(await say("240k", { ...free, memory: 2 * GiB })).toMatchObject({ fits: true, level: "bad" }); // much would come from disk
  expect(await say("800k")).toMatchObject({ fits: false, level: "bad" });
  expect((await say("800k"))!.text).toContain("The most that fits right now is");
  expect((await say("2m"))!.text).toContain("goes up to 1024k");
  expect(await say("4k")).toMatchObject({ context: 0, fits: false });
  fs.rmSync(cudaDir(), { recursive: true });
  // without an NVIDIA card, and for a model that is no mixture of experts
  const plain = { ...m, file: "/nowhere/plain.gguf" }, dense = { ...moe, experts: 0, resident: 5 * GiB, perToken: 40_000, perTokenSmall: 21_000, context: 256 * K };
  saveSettings(plain.file, { shape: { bytes: m.bytes, layout: dense, v: 4 }, wish: 200 * K });
  const spill = await fit("/nowhere/llama-server", plain, Infinity, free);
  expect(spill).toMatchObject({ context: 200 * K, whole: false });
  expect(spill.kv).toContain("q8_0");
  expect((await weigh("/nowhere/llama-server", plain, Infinity, 200 * K, free)).verdict).toMatchObject({ fits: true, level: "bad" }); // layers leave the card
});
test("ways to share an NVIDIA card are timed whole, and refitted to what is free", async () => {
  const all = layouts(qwen4, full, 49152), standard = all[0]!.args, guess = all.find((t) => t.args.includes("draft-mtp"))!.args;
  expect(all.every((t) => t.instead)).toBe(true);
  expect(all.map((t) => t.args.includes("--moe-cache-fit") && (t.args.includes("-ot") || t.args.includes("-ncmoe")))).not.toContain(true); // llama.cpp ignores it then
  expect(num(guess, "--moe-cache-mib")).toBeLessThan(num(all[1]!.args, "--moe-cache-mib") - 464);
  const ready = (vram: number, memory = 9) => ({ context: 49152, note: "", whole: false, layout: qwen4, args: ["standard"], free: { ...full, vram: vram * GiB, memory: memory * GiB }, kv: [] });
  const same = (a: string[]) => [...a].sort().join();
  for (const t of all.filter((t) => t.args.includes("-ncmoe"))) expect(same(safe(t.args, ready(6.8)))).toBe(same(t.args));
  expect(num(safe(standard, ready(6.3)), "--moe-cache-mib")).toBeLessThan(num(standard, "--moe-cache-mib"));
  expect(safe(standard, ready(6.8, 2))).not.toContain("-lm");
  expect(safe(standard, ready(1))).toEqual(["standard"]);
  // settings that an older version saved get the empty part of the card too
  const old = ["-ngl", "99", "-fa", "on", "-ncmoe", "33", "--moe-cache-mib", "1536", "--moe-cache-cpu-share", "0", "-lm", "none", "-ot", "per_layer_token_embd=CPU", "--spec-type", "ngram-map-k"];
  expect(num(safe(old, ready(6.8)), "--moe-cache-mib")).toBeGreaterThan(3500);
  expect(safe(old, ready(6.8))).toContain("ngram-map-k");
});
test("the card is filled by what llama.cpp really left free, and the helper model gets room of its own", async () => {
  const m = { ...model, file: "/nowhere/three.gguf" }, cuda = path.join(cudaDir(), process.platform === "win32" ? "llama-server.exe" : "llama-server"), file = path.join(home, "helpers", "Qwen4-35B-A3B-DFlash2-Q4_K_M.gguf"), signal = new AbortController().signal;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(cudaDir(), { recursive: true });
  for (const f of [cuda, cudaReady()]) fs.writeFileSync(f, "");
  fs.writeFileSync(file, "");
  fs.truncateSync(file, helper.SIZE);
  const fresh = () => { saveSettings(m.file, { shape: { bytes: m.bytes, layout: qwen4, v: 4 }, speed: undefined }); };
  fresh();
  const { context } = await fit(cuda, m, Infinity, full);
  const card = (a: string[]) => held(a, context) + 300 * MiB + (a.includes("-md") ? 310 * MiB : 0), seen: string[][] = [];
  const trial = (gain: number) => async (a: string[]) => { seen.push(a); return { read: 1500, fresh: a.includes("-md") ? 40 * gain : 40, edit: a.includes("-md") ? 40 * gain : 40, left: 7.8 * GiB - card(a) }; };
  const r = await tryHelper(cuda, m, file, { free: full, signal, trial: trial(2) });
  expect(r.args.join(" ")).toContain(`-md ${file} -ngld 99 --spec-type draft-dflash2 --spec-draft-n-max 3`);
  for (const a of seen) expect(7.8 * GiB - card(a)).toBeGreaterThan(0.15 * GiB);
  expect(7.8 * GiB - card(r.args)).toBeLessThan(0.4 * GiB); // closer than the first start could know
  expect(helperTimed(m)).toBe(true);
  expect(upToDate(m, cuda)).toBe(false); // the full search is still offered
  for (const gain of [0.9, 1]) { fresh(); const a = (await tryHelper(cuda, m, file, { free: full, signal, trial: trial(gain) })).args; expect(a).not.toContain("-md"); expect(num(a, "--moe-cache-mib")).toBeGreaterThan(num(seen[0]!, "--moe-cache-mib")); }
  // the full search
  fresh();
  seen.length = 0;
  const best = await optimize("/nowhere/llama-server", m, { cuda, free: full, signal, trial: async (a, _s, server) => { const s = await trial(server === cuda ? 2 : 1)(a); return server !== cuda ? base : a.includes("draft-dflash2,ngram-mod") ? { ...s, edit: 200 } : s; } });
  expect(best).toMatchObject({ server: cuda, helper: true });
  expect(best.args).toContain("draft-dflash2,ngram-mod");
  for (const a of [...seen, best.args]) for (const flag of ["-ncmoe", "--moe-cache-mib", "-ngl", "-md", "--spec-type"]) expect(a.filter((x) => x === flag).length).toBeLessThan(2);
  // without the file, the rest of the settings still works
  for (const f of [file, cudaDir()]) fs.rmSync(f, { recursive: true });
  const ready = { context: 98304, note: "", whole: false, layout: qwen4, args: [], free: full, kv: [] };
  expect(safe(best.args, ready).join(" ")).not.toMatch(/-md|dflash|--spec-draft/);
});
test("long texts are read in larger batches when that is quicker on this card, and nothing else gets slower", async () => {
  const m = { ...model, file: "/nowhere/long.gguf" }, cuda = path.join(cudaDir(), process.platform === "win32" ? "llama-server.exe" : "llama-server"), signal = new AbortController().signal;
  fs.mkdirSync(cudaDir(), { recursive: true });
  for (const f of [cuda, cudaReady()]) fs.writeFileSync(f, "");
  const batch = (a: string[]) => num(a, "-ub"), seen: string[][] = [];
  // someone who updates from 0.17 reads in steps of 2048, which was timed there
  const old: any = { args: ["-ngl", "99", "-fa", "on", "-ncmoe", "35", "--moe-cache-mib", "3000", "--moe-cache-cpu-share", "0", "-ub", "2048"], before: base, after: base, at: 1, server: cuda, batches: true, tried: 2 };
  const run = async (gain: number, writing: number, free = full, speed = old, most = 4096) => {
    saveSettings(m.file, { shape: { bytes: m.bytes, layout: qwen4, v: 4 }, speed });
    seen.length = 0;
    return tryHelper(cuda, m, null, { free, signal, limit: 65536, trial: async (a) => { seen.push(a); const big = batch(a) > 2048; return { read: 900, long: big ? 1000 * gain * (batch(a) > most ? 1.02 : batch(a) / 4096) : 1000, fresh: big ? 40 * writing : 40, edit: big ? 40 * writing : 40 }; } });
  };
  const won = await run(1.25, 0.99);
  expect(seen.map(batch)).toEqual([2048, 4096, 8192]);
  expect(batch((await run(1.5, 1, full, old, 8192)).args)).toBe(8192);
  expect(batch((await run(1.25, 1, full, null)).args)).toBe(4096); // a new model starts there
  expect(batch(seen[0]!)).toBe(4096);
  expect(won.args.join(" ")).toMatch(/-ub 4096.* -b 4096/);
  expect(won).toMatchObject({ batches: true, after: { long: 1250 }, before: { long: 1000 } });
  expect(won.helper).toBeUndefined(); // still to be timed
  for (const flag of ["-ub", "-b"]) expect(won.args.filter((x) => x === flag)).toHaveLength(1);
  expect(batch((await run(1.25, 0.9)).args)).toBe(2048); // writing would suffer
  expect(batch((await run(1.05, 1)).args)).toBe(2048); // hardly quicker
  await run(1.25, 1, { ...full, vram: 4.2 * GiB });
  expect(seen.map(batch)).not.toContain(8192); // no room, so it is not tried
  // with less free later on, the batches shrink again
  const less = safe(won.args, { context: 98304, note: "", whole: false, layout: qwen4, args: ["standard"], free: { ...full, vram: 3.6 * GiB }, kv: [] });
  expect(batch(less)).toBeLessThan(4096);
  expect(less).not.toContain("-b");
  fs.rmSync(cudaDir(), { recursive: true });
});
test("the processor's share and repeated text are timed once, and kept only if they help", async () => {
  const m = { ...model, file: "/nowhere/share.gguf" }, cuda = path.join(cudaDir(), process.platform === "win32" ? "llama-server.exe" : "llama-server"), signal = new AbortController().signal;
  fs.mkdirSync(cudaDir(), { recursive: true });
  for (const f of [cuda, cudaReady()]) fs.writeFileSync(f, "");
  const share = (a: string[]) => num(a, "--moe-cache-cpu-share"), seen: string[][] = [];
  const run = (gain: number, edit: number, speed?: any) => {
    saveSettings(m.file, { shape: { bytes: m.bytes, layout: qwen4, v: 4 }, speed });
    seen.length = 0;
    return tryHelper(cuda, m, null, { free: full, signal, trial: async (a) => { seen.push(a); const w = share(a) ? 30 * gain : 30; return { read: 900, long: 1000, fresh: w, edit: a.includes("ngram-mod") ? w * edit : w }; } });
  };
  const won = await run(1.4, 3);
  expect(share(won.args)).toBe(0.75);
  expect(won.args.join(" ")).toContain("--spec-type ngram-mod");
  expect(won.after).toMatchObject({ fresh: 42, edit: 126 });
  const same = await run(0.9, 0.9);
  expect(share(same.args)).toBe(0);
  expect(same.args).not.toContain("--spec-type");
  // someone who updates: the helper and the batches are settled, only what is new is timed
  const old = { ...won, args: same.args, tried: undefined, helper: true };
  const again = await run(1.4, 1, old);
  expect(seen).toHaveLength(3);
  expect(again).toMatchObject({ helper: true, batches: true });
  const less = safe(won.args, { context: 98304, note: "", whole: false, layout: qwen4, args: ["standard"], free: { ...full, vram: 5.2 * GiB }, kv: [] });
  expect(share(less)).toBe(0.75);
  fs.rmSync(cudaDir(), { recursive: true });
});
test("two engines are raced once, and the quicker is used from then on", async () => {
  const quick = path.join(home, "quick-server"), old = path.join(home, "old-server"), m = { ...model, file: "/nowhere/race.gguf" };
  fs.writeFileSync(quick, ""); fs.writeFileSync(old, "");
  const run = (gain: number) => race(old, quick, m, { signal: new AbortController().signal, trial: async (_a, _s, server) => { if (!gain && server === quick) throw new Error("does not start"); return server === quick ? { read: 300 * gain, fresh: 20 * gain, edit: 20 * gain } : base; } });
  expect((await run(2)).server).toBe(quick);
  expect(settled(m, quick)?.server).toBe(quick);
  for (const gain of [0.9, 0]) { await run(gain); expect(settled(m, quick)?.server).toBe(old); }
  const broken = (bad: string[]) => race(old, quick, m, { signal: new AbortController().signal, trial: async (_a, _s, server) => { if (bad.includes(server)) throw new Error("does not start"); return base; } });
  expect((await broken([old])).server).toBe(quick);
  await expect(broken([old, quick])).rejects.toThrow("Neither");
  expect(upToDate(m, quick)).toBe(false); // the full search is still offered
});
test("nothing better keeps the settings it started with", async () => {
  const m = { ...model, file: "/nowhere/whole.gguf" };
  saveSettings(m.file, { shape: { bytes: m.bytes, layout: { ...dense, resident: 1e9 }, v: 4 } });
  const r = await optimize("/nowhere/llama-server", m, { signal: new AbortController().signal, trial: async () => base });
  expect(summary(r)).toContain("already the quickest");
});
test("both engines are compared, and the winner is used from then on", async () => {
  const cuda = path.join(home, "cuda-server"), old = "/nowhere/llama-server", m = { ...model, file: "/nowhere/two.gguf" };
  fs.writeFileSync(cuda, "");
  const run = (gain: number) => optimize(old, m, { cuda, signal: new AbortController().signal, trial: async (_a, _s, server) => (server === cuda ? { read: 300 * gain, fresh: 20 * gain, edit: 20 * gain } : base) });
  const won = await run(4);
  expect(won).toMatchObject({ args: [], server: cuda, before: base });
  expect(summary(won)).toContain("NVIDIA cards is quicker");
  expect(settled(m, cuda)).toEqual({ server: cuda, args: [] });
  const lost = await run(0.5);
  expect(lost.server).toBe(old);
  expect(summary(lost)).toContain("already the quickest");
  expect(settled(m, "/another/build")).toBeNull(); // not among those compared
});
test("settings of the expert cache build on it, and it replaces batch and thread trials", () => {
  const all = rounds({ ...moe, mtp: true }, false, 16, "/c").flat();
  expect(all[0]!.server).toBe("/c");
  expect(all.find((t) => t.args[0] === "--moe-cache-cpu-share")!.needs).toBe("--moe-cache-fit");
  expect(all.filter((t) => t.args[0] === "-t" || t.args[0] === "-ub").every((t) => t.unless === "--moe-cache-fit")).toBe(true);
});
test("the NVIDIA engine counts only after its setup finished", async () => {
  fs.mkdirSync(cudaDir(), { recursive: true });
  const exe = path.join(cudaDir(), process.platform === "win32" ? "llama-server.exe" : "llama-server"), own = path.join(home, "own");
  fs.writeFileSync(exe, ""); fs.writeFileSync(own, "");
  expect(cudaServer()).toBeNull();
  fs.writeFileSync(cudaReady(), "");
  expect(cudaServer()).toBe(exe);
  expect(findLlamaServer(own)).toBe(own);
  expect(await missing(exe)).toBe(false);
  fs.rmSync(cudaDir(), { recursive: true });
});

test("experts are locked in memory only as far as the memory and the card allow", () => {
  const l = { ...moe, resident: 11 * GiB, experts: 8.7 * GiB, layers: 41, perToken: 25_000 };
  expect(locked(l, free(6, 30), 32768, 64 * GiB)).toEqual(["-lm", "dio"]);
  const some = locked(l, free(7, 8), 32768, 16 * GiB)!;
  expect(some.slice(0, 2)).toEqual(["-ngl", "99"]);
  expect(Number(some[3])).toBe(36); // half of 16 GB is the most a card may use on Windows
  expect(some).toContain("--cache-ram");
  expect(locked(l, free(6, 2), 32768, 16 * GiB)).toBeNull();
  expect(locked(dense, free(6, 30), 32768, 64 * GiB)).toBeNull();
  expect(launchArgs("/s", model, 4096, some).full.filter((a) => a === "--cache-ram")).toHaveLength(1);
  const ready = (memory: number) => ({ context: 1, note: "", whole: false, layout: l, args: ["--moe-cache-fit"], free: free(6, memory), kv: [] });
  expect(safe(some, ready(8))).toEqual(some);
  expect(safe(some, ready(5))).toEqual(["--moe-cache-fit"]);
  expect(safe(["-ub", "1024"], ready(1))).toEqual(["-ub", "1024"]);
});
test("the new trials run only where they can help", () => {
  const names = (whole: boolean, cuda?: string) => rounds(moe, whole, 16, cuda, { locked: ["-lm", "dio"], image: true }).flat().map((t) => t.args[0]);
  for (const a of ["-lm", "--no-mmproj-offload", "--fit-target"]) { expect(names(false, "/c")).toContain(a); expect(names(true, "/c")).not.toContain(a); }
  expect(names(false)).not.toContain("-lm");
});
test("settings saved before models were forced onto the card get that too", () => {
  const r = { context: 32768, note: "", whole: true, layout: dense, args: ["-ngl", "99", "-fa", "on"], free: free(24, 9), kv: [] };
  expect(safe(["-ub", "1024"], r)).toEqual(["-ngl", "99", "-fa", "on", "-ub", "1024"]);
  expect(safe(["-ub", "1024"], { ...r, whole: false })).toEqual(["-ub", "1024"]);
});
test("results of an older set of trials are used, but offered again", async () => {
  const m = { ...model, file: "/nowhere/three.gguf" };
  saveSettings(m.file, { speed: { args: ["-ub", "1024"], before: base, after: base, at: 1 } });
  expect(settled(m, "/nowhere/llama-server")?.args).toEqual(["-ub", "1024"]);
  expect(upToDate(m, "/nowhere/llama-server")).toBe(false);
  await optimize("/nowhere/llama-server", m, { signal: new AbortController().signal, trial: async () => base });
  expect(upToDate(m, "/nowhere/llama-server")).toBe(true);
});

test("a context in 8 bits is used when it buys clearly more room", async () => {
  const m = { ...model, file: "/nowhere/four.gguf" }, at = async (layout: Layout, f: { vram: number; memory: number }, limit = Infinity) => {
    saveSettings(m.file, { shape: { bytes: m.bytes, layout, v: 4 } });
    return fit("/nowhere/llama-server", m, limit, f);
  };
  // Qwen4 in 2 bits on a card with 8 GB and a computer with 16 GB, after Windows and other programs
  const qwen = { ...moe, resident: 11.61e9, experts: 9.34e9, active: 8 / 256, perToken: 25_580, perTokenSmall: 13_350 };
  const plain = await at({ ...qwen, perTokenSmall: undefined }, free(6, 8)), small = await at(qwen, free(6, 8));
  expect(plain).toMatchObject({ context: 49152, kv: [] });
  expect(small).toMatchObject({ context: 98304, kv: ["-ctk", "q8_0", "-ctv", "q8_0"] });
  expect((await at(qwen, free(6, 8), 32768)).kv).toEqual(["-ctk", "q8_0", "-ctv", "q8_0"]); // more of the card for the experts
  expect((await at(qwen, free(24, 30))).kv).toEqual([]); // room enough
});

test("a model works alone for a reason, and the largest ones get a swarm too where there is room", async () => {
  const K = 1024, m = { ...model, file: "/nowhere/alone.gguf" }, server = cudaServer() ?? "/nowhere/llama-server";
  const small: Layout = { ...dense, resident: 2.5 * GiB, perToken: 36_864 };
  const ask = async (layout: Layout, vram: number, now: number) => {
    saveSettings(m.file, { shape: { bytes: m.bytes, layout, v: 4 } });
    const o = await others(server, m, Infinity, { ...free(vram, 9), ram: 16 * GiB }), at = (c: number) => { const r = o.at(c); return r.context < c ? 0 : seatsFor(r.context, r.whole, r.layout?.window); };
    return { can: at(now), why: whyAlone(now, layout.context, at, o.free.vram, o.card(24576)) };
  };
  const laptop = await ask(qwen4, 6.9, 128 * K);
  expect(laptop.can).toBe(0);
  expect(laptop.why).toMatch(/^This model is too large to swarm on your PC\. It needs about \d+\.\d GB of graphics memory, and 6\.9 GB can be used\.$/);
  expect((await ask(qwen4, 22.5, 128 * K)).can).toBeGreaterThan(5); // the same one on a card with 24 GB
  expect((await ask(small, 6.9, 32 * K)).can).toBe(2);
  const long = await ask(small, 6.9, 256 * K), fits = Number(long.why.match(/^There is no room for a swarm with a context of 256k\. Choose (\d+)k or less\.$/)?.[1]);
  expect(long.can).toBe(0);
  expect((await ask(small, 6.9, fits * K)).can).toBeGreaterThan(1); // and that is true
  expect((await ask(small, 6.9, (fits + 4) * K)).can).toBe(0);
  expect((await ask(small, 6.9, 16 * K)).why).toBe("A swarm needs a context of at least 24k, and this one is 16k. Choose a larger one.");
  expect((await ask(small, 0, 32 * K)).why).toStartWith("A swarm needs a graphics card");
  expect((await ask({ ...small, window: 0.9 * GiB }, 6.9, 32 * K)).why).toBe("This model is too large to swarm on your PC.");
});
