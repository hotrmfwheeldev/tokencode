import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findModels, launchArgs, pickModel } from "../src/models";
import { riskOf } from "../src/tools/risk";

test("finds models, pairs projectors, joins split files and skips helper files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode models "));
  const make = (name: string, mb = 60) => {
    const p = path.join(dir, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.closeSync(fs.openSync(p, "w"));
    fs.truncateSync(p, mb * 1_000_000); // sparse
  };
  make("a/Qwen4-35B-A3B-IQ2.gguf", 90);
  make("a/mmproj-F16.gguf");
  make("a/per_layer_token_embd.gguf");
  make("b/big-00001-of-00002.gguf");
  make("b/big-00002-of-00002.gguf");
  make("c/half-00001-of-00002.gguf"); // incomplete download
  make("c/tiny.gguf", 1);
  const found = findModels([], [dir]);
  expect(found.map((m) => m.name)).toEqual(["big", "Qwen4-35B-A3B-IQ2"]);
  expect(found[0].bytes).toBe(120_000_000);
  const q = found[1];
  const { full, minimal } = launchArgs("/x/llama server", q);
  expect(full).toContain(q.file);
  expect(full).toContain("--mmproj");
  expect(full).toContain("--lazy-mode");
  expect(minimal).not.toContain("--lazy-mode");
  expect(pickModel(found, "big")?.name).toBe("big");
  expect(pickModel(found, "none", 110_000_000)?.name).toBe("Qwen4-35B-A3B-IQ2");
});

test("Windows destructive commands need approval", () => {
  for (const c of ["rmdir /s /q build", "del /q *.ts", "Remove-Item -Recurse src", "format C:"]) expect(riskOf(c)).not.toBeNull();
  for (const c of ["dir", "npm run format", "type a.txt"]) expect(riskOf(c)).toBeNull();
});
