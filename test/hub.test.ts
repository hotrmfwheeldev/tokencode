import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { layout, parseHeader } from "../src/gguf";
import { budget, estimate, FEATURED, Hub, projector, rate, safeName, variants } from "../src/hub";
import { parseDevices } from "../src/hardware";
import { modelSettings } from "../src/models";

const GiB = 1024 ** 3;
/** A small but valid GGUF header, followed by `body` bytes of weights. */
export function gguf(body: number, arch = "qwen3moe"): Buffer {
  const out: Buffer[] = [], u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); out.push(b); }, u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); out.push(b); };
  const str = (s: string) => { u64(Buffer.byteLength(s)); out.push(Buffer.from(s)); }, num = (k: string, n: number) => { str(`${arch}.${k}`); u32(4); u32(n); };
  out.push(Buffer.from("GGUF")); u32(3); u64(2); u64(10);
  str("general.architecture"); u32(8); str(arch);
  str("tokenizer.ggml.tokens"); u32(9); u32(8); u64(5000); for (let i = 0; i < 5000; i++) str(`t${i}`);
  num("context_length", 262144); num("block_count", 4); num("embedding_length", 256); num("attention.head_count", 4); num("attention.head_count_kv", 2); num("attention.key_length", 64); num("expert_count", 8); num("expert_used_count", 2);
  const dense = Math.floor(body / 128) * 32; // a quarter, aligned
  for (const [name, off] of [["token_embd.weight", 0], ["blk.0.ffn_up_exps.weight", dense]] as const) { str(name); u32(2); u64(256); u64(Math.max(1, Math.floor(body / 256))); u32(1); u64(off); }
  const head = Buffer.concat(out), pad = Buffer.alloc((32 - (head.length % 32)) % 32);
  return Buffer.concat([head, pad, Buffer.alloc(body, 7)]);
}

test("a GGUF header gives sizes, expert share and context memory", () => {
  const f = gguf(12800), l = layout([parseHeader(f, f.length)]);
  expect(l).toMatchObject({ arch: "qwen3moe", context: 262144, resident: 12800, experts: 9600, active: 0.25, lazy: 0, perToken: 2 * 4 * 128 * 2, window: 0, passes: 1 });
  expect(() => parseHeader(f.subarray(0, 900), f.length)).toThrow();
  expect(() => parseHeader(Buffer.from("not a model file at all"), 23)).toThrow("not a GGUF");
});

test("layers that only guess are counted apart, as llama.cpp loads them only when used", () => {
  const t = (name: string, bytes: number, count = bytes) => ({ name, bytes, count, offset: 0 }), x = (k: string, v: any): [string, any] => [`m.${k}`, v];
  const tensors = [t("token_embd.weight", 50, 640), t("output.weight", 60), t("blk.0.ffn_up_exps.weight", 100), t("blk.0.attn_q.weight", 6), t("blk.0.indexer.q_proj.weight", 4), t("blk.1.ffn_up_exps.weight", 300), t("blk.2.ffn_up_exps.weight", 500), t("blk.2.nextn.eh_proj.weight", 7)];
  const l = layout([{ tensors, meta: new Map<string, any>([["general.architecture", "m"], x("block_count", 3), x("nextn_predict_layers", 1), x("embedding_length", 64), x("attention.head_count", 1)]) }] as any);
  expect(l).toMatchObject({ layers: 2, each: [100, 300], experts: 400, resident: 520, guess: 507, words: 50, vocab: 10, mtp: true, scores: true });
});

test("sliding, recurrent and looped layers are counted for what they cost", () => {
  const x = (k: string, v: any): [string, any] => [k === "general.architecture" ? k : `m.${k}`, v];
  const l = layout([{ tensors: [], meta: new Map([x("general.architecture", "m"), x("block_count", 4), x("attention.head_count", 8), x("attention.head_count_kv", 2), x("attention.key_length", 100), x("attention.value_length", 100), x("attention.sliding_window", 1024), x("attention.sliding_window_pattern", [true, false, false, false]), x("attention.recurrent_layers", [false, false, true, false]), x("loop.start", 0), x("loop.end", 2), x("loop.count", 3)]) }]);
  expect(l).toMatchObject({ perToken: (3 + 1) * 2 * 200 * 2, window: 3 * 2 * 200 * 2 * 1536, passes: 2 });
});

test("groups files into variants and picks the image part", () => {
  const f = (p: string) => ({ path: p, bytes: 10 });
  const files = ["M-Q4_K_M.gguf", "Q8/M-Q8-00001-of-00002.gguf", "Q8/M-Q8-00002-of-00002.gguf", "M-BF16-00001-of-00003.gguf", "mmproj-BF16.gguf", "mmproj-F16.gguf", "MTP/M-MTP.gguf", "imatrix.gguf", "engram/M-engram.gguf_file", "README.md"].map(f);
  expect(variants("a/b", files).map((v) => [v.name, v.bytes])).toEqual([["M-Q4_K_M", 10], ["M-Q8", 20]]);
  expect(projector(files)?.path).toBe("mmproj-F16.gguf");
  // Same names twice: only the copies plain llama.cpp can read count.
  expect(variants("a/b", ["L-Q2.gguf", "Mainline_Support/L-Q2.gguf_file", "Mainline_Support/dspark-L-Q8_0.gguf_file", "Old_Support/L-Q2.gguf_file"].map(f)).map((v) => [v.name, v.parts[0]!.path])).toEqual([["L-Q2", "Mainline_Support/L-Q2.gguf_file"]]);
  for (const bad of ["../x.gguf", "a/../../x", "C:/x", "/x", "a\\b", "con.gguf", ".git/x"]) expect(safeName(bad)).toBe(false);
});

test("choices follow the computer and the goal", () => {
  expect(parseDevices("Available devices:\n  Vulkan0: NVIDIA GeForce RTX 4060 (8188 MiB, 7400 MiB free)\n  Vulkan1: Intel(R) UHD Graphics 770 (8000 MiB, 7900 MiB free)\n")).toEqual([{ name: "NVIDIA GeForce RTX 4060", bytes: 8188 * 1024 ** 2 }]);
  const small = budget([{ name: "g", bytes: 8 * GiB }], 16 * GiB), big = budget([{ name: "g", bytes: 24 * GiB }], 64 * GiB);
  const moe = (gb: number, bits: number) => ({ arch: "x", context: 1048576, resident: gb * 1e9, experts: gb * 0.85e9, active: 0.06, lazy: 0, bits, perToken: 40_000, window: 0, passes: 1 });
  const pick = (hw: typeof small, goal: any) => ([[9, 2.6], [13, 3.7], [17, 5], [28, 8]] as const).map(([g, b]) => ({ g, fit: rate(moe(g, b), hw, goal) })).filter((x) => x.fit).sort((a, b) => b.fit!.score - a.fit!.score)[0]!;
  expect(rate(moe(28, 8), small, "accuracy")).toBeNull(); // would not fit in memory
  expect(pick(big, "balanced").g).toBeGreaterThanOrEqual(pick(small, "balanced").g);
  expect(pick(small, "accuracy").g).toBeGreaterThanOrEqual(pick(small, "speed").g);
  expect(pick(small, "context").fit!.context).toBeGreaterThanOrEqual(pick(small, "accuracy").fit!.context);
  // A dense model that spills out of the graphics card is far slower than a mixture of experts of the same size.
  expect(estimate(moe(13, 4), small, 32768).speed).toBeGreaterThan(3 * estimate({ ...moe(13, 4), experts: 0, active: 1 }, small, 32768).speed);
});

let server: ReturnType<typeof Bun.serve>, dir: string, home: string | undefined;
const good = gguf(400_000), other = gguf(900_000), image = Buffer.alloc(5000, 1);
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
let cut = 0, ranges: (string | null)[] = [], wrongHash = false, slow = false;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode hub "));
  home = process.env.TOKENCODE_HOME;
  process.env.TOKENCODE_HOME = path.join(dir, "home");
  const files: Record<string, Buffer> = { "M-Q2.gguf": good, "M-Q4.gguf": other, "mmproj-F16.gguf": image };
  server = Bun.serve({ port: 0, fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === "/api/models") return Response.json([{ id: "maker/M-GGUF", downloads: 5, likes: 1 }, { id: "../bad", downloads: 1 }]);
    if (u.pathname === "/api/models/maker/M-GGUF/tree/main") return Response.json(Object.entries(files).map(([p, b]) => ({ type: "file", path: p, size: 130, lfs: { oid: wrongHash ? "0".repeat(64) : sha(b), size: b.length } })));
    if (u.pathname.startsWith("/api/models/closed/")) return new Response("", { status: 401 });
    const b = files[u.pathname.split("/resolve/main/")[1] ?? ""];
    if (!b) return new Response("", { status: 404 });
    const range = req.headers.get("range"), from = Number(range?.match(/bytes=(\d+)-/)?.[1] ?? 0);
    ranges.push(range);
    if (slow) return new Response(new ReadableStream({ async pull(c) { c.enqueue(b.subarray(0, 1000)); await Bun.sleep(50); } }), { status: 200 });
    if (!range && cut-- > 0) return new Response(new ReadableStream({ start(c) { c.enqueue(b.subarray(0, 100_000)); c.close(); } }));
    return new Response(b.subarray(from), { status: range ? 206 : 200 });
  } });
});
afterAll(() => { server.stop(true); if (home === undefined) delete process.env.TOKENCODE_HOME; else process.env.TOKENCODE_HOME = home; fs.rmSync(dir, { recursive: true, force: true }); });
const hub = (sub: string) => new Hub(() => null, `http://127.0.0.1:${server.port}`, () => path.join(dir, sub));

test("searches, plans, and says why a repository cannot be used", async () => {
  expect(await hub("a").search("m")).toEqual([{ id: "maker/M-GGUF", downloads: 5, likes: 1 }]);
  const p = await hub("a").plan(["maker/M-GGUF"]);
  expect(p).toMatchObject({ arch: "qwen3moe", runs: null, vision: true });
  expect(p.best?.name).toBeTruthy();
  await expect(hub("a").plan(["closed/x"])).rejects.toThrow("approval");
  await expect(hub("a").plan(["../../etc"])).rejects.toThrow("not a model name");
});

test("a broken download continues, is checked, and saves its settings", async () => {
  cut = 1; ranges = [];
  const h = hub("b"), m = await h.install("maker/M-GGUF", "M-Q2", "balanced").catch((e) => e);
  // The test model is under the 50 MB limit of findModels, so only the last step can fail.
  expect(String(m)).toContain("could not be read");
  const file = path.join(dir, "b/maker_M-GGUF/M-Q2/M-Q2.gguf");
  expect(sha(fs.readFileSync(file))).toBe(sha(good));
  expect(ranges).toContain("bytes=100000-");
  expect(fs.existsSync(path.join(path.dirname(file), "mmproj-F16.gguf"))).toBe(true);
  expect(modelSettings()[file]!.context).toBeGreaterThanOrEqual(16384);
});

test("a damaged file is removed and a stop is reported", async () => {
  wrongHash = true;
  const h = hub("c");
  await expect(h.install("maker/M-GGUF", "M-Q2", "balanced")).rejects.toThrow("damaged");
  expect(fs.readdirSync(path.join(dir, "c/maker_M-GGUF/M-Q2"))).toEqual([]);
  wrongHash = false; slow = true;
  const s = hub("d"), job = s.install("maker/M-GGUF", "M-Q2", "balanced").catch(() => {});
  await Bun.sleep(150);
  s.cancel();
  await job;
  slow = false;
  expect(s.progress?.state).toBe("cancelled");
  expect(s.busy).toBe(false);
  // Another live process holds the folder; a leftover from a dead one does not count.
  const lock = path.join(dir, "e/maker_M-GGUF/M-Q2/.downloading"), e = hub("e");
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, String(process.ppid));
  await expect(e.install("maker/M-GGUF", "M-Q2", "balanced")).rejects.toThrow("Another tokencode window");
  fs.writeFileSync(lock, "999999999");
  await expect(e.install("maker/M-GGUF", "M-Q2", "balanced")).rejects.toThrow("could not be read"); // too small to be listed
  expect(fs.existsSync(lock)).toBe(false);
});

test("a suggestion with a fixed file only ever offers that file", async () => {
  const f = FEATURED.find((x) => x.menu)!;
  expect(f.file).toContain("Q4_K_M");
  expect(f.repos.length).toBe(1);
  expect(variants(f.repos[0]!, [{ path: `${f.file}.gguf`, bytes: 5 }]).map((v) => v.name)).toEqual([f.file!]);
});
