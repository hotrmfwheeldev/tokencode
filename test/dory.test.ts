import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode-dory-")), old = process.env.TOKENCODE_HOME;
process.env.TOKENCODE_HOME = home;
afterAll(() => { if (old === undefined) delete process.env.TOKENCODE_HOME; else process.env.TOKENCODE_HOME = old; fs.rmSync(home, { recursive: true, force: true }); });
const { missing, runs, serverFor } = await import("../src/dory");
const { doryDir, doryReady, isDory, launchArgs } = await import("../src/models");
const { layout } = await import("../src/gguf");

const text = (s: string) => { const b = Buffer.alloc(8 + s.length); b.writeBigUInt64LE(BigInt(s.length)); b.write(s, 8); return b; };
const gguf = (name: string, arch: string) => {
  const head = Buffer.alloc(24); head.write("GGUF"); head.writeUInt32LE(3, 4); head.writeBigUInt64LE(1n, 16);
  const file = path.join(home, name); fs.writeFileSync(file, Buffer.concat([head, text("general.architecture"), Buffer.from([8, 0, 0, 0]), text(arch)])); return file;
};
const exe = process.platform === "win32" ? "llama-server.exe" : "llama-server";
const server = (dir: string, types: string) => { fs.mkdirSync(dir, { recursive: true }); const f = path.join(dir, exe); fs.writeFileSync(f, `x\0qwen3moe\0${types}`); return f; };

test("Dory 2.0 gets its own engine, and other models keep theirs", () => {
  const usual = server(path.join(home, "usual"), ""), newer = server(path.join(home, "newer"), "dory2\0"), d = gguf("a.gguf", "dory2"), q = gguf("dory2.gguf", "qwen3");
  expect([isDory(d), isDory(q)]).toEqual([true, false]);
  expect(serverFor(usual, d)).toBe(usual); // not there yet
  const own = server(doryDir(), "dory2\0");
  expect(serverFor(usual, d)).toBe(usual); // not checked yet
  fs.writeFileSync(doryReady(), "");
  expect([serverFor(usual, d), serverFor(usual, q), serverFor(newer, d)]).toEqual([own, usual, newer]);
  expect([runs(usual, "dory2"), runs(usual, "other"), missing(usual)]).toEqual([true, false, false]);
  expect(launchArgs(own, { name: "a", file: d, bytes: 1 }).full.join(" ")).toContain("--override-kv dory2.num_loops=int:2");
  expect(launchArgs(usual, { name: "b", file: q, bytes: 1 }).full).not.toContain("--override-kv");
});

test("only the layers of Dory 2.0 that remember take context memory", () => {
  const k = "dory2.", meta = new Map<string, any>([["general.architecture", "dory2"], [k + "block_count", 6], [k + "layer_pattern", "M*M*M*"], [k + "input_layer_count", 2], [k + "recurrent_layer_count", 2],
    [k + "attention.head_count", 4], [k + "attention.head_count_kv", 2], [k + "attention.key_length", 8], [k + "attention.value_length", 8]]);
  const l = layout([{ meta, tensors: [] }]);
  expect([l.perToken, l.passes]).toEqual([4 * 2 * 16 * 2, 8 / 6]);
});
