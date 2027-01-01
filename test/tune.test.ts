import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Layout } from "../src/gguf";
import { judgeFree } from "../src/hardware";
import { launchArgs, modelSettings, saveSettings } from "../src/models";
import { chooseContext, fit, optimize, rounds, type Speed } from "../src/tune";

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
  expect(chooseContext(moe, free(2, 4))).toEqual({ context: 16384, tight: true });
});
test("context stops growing when it would push a dense model off the card", () => {
  const roomy = chooseContext(dense, free(6.8, 20)).context;
  expect(roomy).toBeLessThan(65536); // 131072 fits in memory, but would be much slower
  expect(chooseContext(dense, free(24, 20)).context).toBe(131072);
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
