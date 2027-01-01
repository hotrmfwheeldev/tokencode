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
import { chooseContext, fit, layouts, locked, optimize, race, rounds, safe, settled, summary, upToDate, usual, type Speed } from "../src/tune";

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
test("before optimizing, the expert cache is used only on CUDA and when the experts fit in memory", () => {
  const l = { ...moe, mtp: true };
  // Qwen4 in 1 bit on an 8 GB card. Its owner found 32 by hand.
  const qwen: Layout = { ...moe, resident: 10.36e9, experts: 8.33e9, lazy: 11e9, perToken: 12_800, layers: 41 };
  const args = usual(qwen, false, free(7, 9), true, 81920), away = Number(args[args.indexOf("-ncmoe") + 1]);
  expect(away).toBeGreaterThanOrEqual(31);
  expect(away).toBeLessThanOrEqual(38);
  expect(args.join(" ")).toContain("-ub 2048");
  const short = usual(qwen, false, free(7, 7.5), true, 81920); // little memory: fewer experts there, smaller batches
  expect(short).not.toContain("-ub");
  expect(Number(short[short.indexOf("-ncmoe") + 1])).toBeLessThan(away);
  expect(args.join(" ")).toContain("-ngl 99 -fa on");
  expect(args.join(" ")).toContain("-lm none -ot per_layer_token_embd=CPU");
  expect(usual(qwen, false, free(7, 3), true, 81920)).not.toContain("-lm"); // not enough memory to hold them
  expect(usual(qwen, false, free(3, 9), true, 81920)).toEqual([]);
  expect(usual(qwen, false, free(7, 9), false)).toEqual([]);
  expect(usual(dense, true, free(24, 9), false)).toEqual(["-ngl", "99", "-fa", "on"]);
  expect(usual(dense, false, free(3, 12), true)).toEqual([]);
});
test("ways to share an NVIDIA card are timed whole, and refitted when less of it is free", async () => {
  const l: Layout = { ...moe, resident: 10.36e9, experts: 8.33e9, lazy: 11e9, perToken: 12_800, layers: 41, mtp: true }, f = free(7, 10);
  const all = layouts(l, f, 49152), num = (a: string[], flag: string) => Number(a[a.indexOf(flag) + 1]);
  expect(all.every((t) => t.instead)).toBe(true);
  expect(all.map((t) => t.args.includes("--moe-cache-fit") && (t.args.includes("-ot") || t.args.includes("-ncmoe")))).not.toContain(true); // llama.cpp ignores it then
  const big = all.find((t) => t.name.includes("largest"))!.args, guess = all.find((t) => t.args.includes("draft-mtp,ngram-mod"))!.args;
  expect(num(big, "-ncmoe")).toBe(41);
  expect(num(big, "--moe-cache-mib")).toBeGreaterThan(1536);
  expect(num(guess, "--moe-cache-mib")).toBe(1024);
  const ready = (vram: number, memory = 10) => ({ context: 49152, note: "", whole: false, layout: l, args: ["standard"], free: free(vram, memory), kv: [] });
  for (const t of all.filter((t) => t.args.includes("-ncmoe"))) expect(safe(t.args, ready(7))).toEqual(t.args);
  expect(num(safe(big, ready(6.5)), "--moe-cache-mib")).toBeLessThan(num(big, "--moe-cache-mib"));
  expect(num(safe(all[0]!.args, ready(6.5)), "-ncmoe")).toBeGreaterThan(num(all[0]!.args, "-ncmoe"));
  expect(safe(all[0]!.args, ready(7, 4))).not.toContain("-lm");
  expect(safe(big, ready(3))).toEqual(["standard"]);
  // the winner replaces the settings it was compared with
  const m = { ...model, file: "/nowhere/three.gguf" }, cuda = path.join(home, "cuda-three"), seen: string[][] = [];
  fs.writeFileSync(cuda, "");
  saveSettings(m.file, { shape: { bytes: m.bytes, layout: l, v: 2 } });
  const r = await optimize("/nowhere/llama-server", m, { cuda, free: free(7, 10), signal: new AbortController().signal, trial: async (a) => { seen.push(a); return a.includes("2048") ? { read: 1500, fresh: 60, edit: 60 } : base; } });
  for (const a of [...seen, r.args]) for (const flag of ["-ncmoe", "--moe-cache-mib", "-ngl"]) expect(a.filter((x) => x === flag).length).toBeLessThan(2);
  expect(seen.length).toBeGreaterThan(6);
  expect(r).toMatchObject({ server: cuda, args: all[0]!.args });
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
  saveSettings(m.file, { shape: { bytes: m.bytes, layout: { ...dense, resident: 1e9 }, v: 2 } });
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
    saveSettings(m.file, { shape: { bytes: m.bytes, layout, v: 2 } });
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
