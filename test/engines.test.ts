import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config";
import { currentEngine, detectContext, useModel } from "../src/engines";
import { InferenceClient } from "../src/inference/client";
import { createLogger } from "../src/log";
import { Metrics } from "../src/metrics";
import { lineDiff } from "../src/tools/diff";

test("switching engines picks a listed model, keeps keys apart, and drops extras a strict server rejects", async () => {
  const bodies: any[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.url.endsWith("/models")) return Response.json({ data: [{ id: "tiny" }] });
      if (new URL(req.url).pathname === "/props") return new Response("no", { status: 404 });
      const body: any = await req.json();
      bodies.push({ body, auth: req.headers.get("authorization") });
      if (body.cache_prompt) return new Response('{"error":"unknown field cache_prompt"}', { status: 400 });
      return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    },
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode-eng-"));
  const cfg = loadConfig(root, { apiKey: "secret", engines: { other: { url: `http://localhost:${server.port}/v1` } } }).config;
  await useModel(cfg, "other");
  expect([cfg.model, cfg.apiKey, currentEngine(cfg)]).toEqual(["tiny", "", "other"]);
  await expect(useModel(cfg, "other", "missing")).rejects.toThrow("Available: tiny");
  const client = new InferenceClient(cfg, createLogger(null, "t"), new Metrics());
  expect((await client.chat({ messages: [{ role: "user", content: "hi" }] })).content).toBe("ok");
  expect(bodies.length).toBe(2);
  expect(bodies[1].body.cache_prompt).toBeUndefined();
  expect(bodies[1].auth).toBeNull();
  server.stop(true);
});

test("line diff shows only changes with context", () => {
  const before = Array.from({ length: 30 }, (_, i) => `l${i}`).join("\n");
  const d = lineDiff(before, before.replace("l15", "new"));
  expect(d).toContain("-l15\n+new");
  expect(d).not.toContain("l5\n");
});

test("context size is detected, capped by a user setting, and learned from overflow errors", async () => {
  let mode = "props";
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const p = new URL(req.url).pathname;
      if (p === "/props") return mode === "props" ? Response.json({ default_generation_settings: { n_ctx: 65536 } }) : new Response("", { status: 404 });
      if (p === "/v1/models") return Response.json({ data: [{ id: "m", ...(mode === "models" ? { context_length: 8192 } : { meta: { n_ctx_train: 999999 } }) }] });
      return new Response('{"error":{"message":"request exceeds the available context size (4096 tokens)","n_ctx":4096}}', { status: 400 });
    },
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode-ctx-"));
  const over = { model: "m", endpoint: `http://localhost:${server.port}/v1/chat/completions` };
  const cfg = loadConfig(root, over).config;
  expect(await detectContext(cfg)).toEqual({ size: 65536, detected: true });
  mode = "models";
  expect((await detectContext(cfg)).size).toBe(8192);
  expect(cfg.maxTokens).toBe(2048);
  mode = "none";
  expect(await detectContext(cfg)).toEqual({ size: 16384, detected: false });
  const client = new InferenceClient(cfg, createLogger(null, "t"), new Metrics());
  await expect(client.chat({ messages: [{ role: "user", content: "hi" }] })).rejects.toThrow();
  expect(cfg.maxContextTokens).toBe(4096);
  mode = "props";
  const capped = loadConfig(root, { ...over, maxContextTokens: 20000 }).config;
  expect((await detectContext(capped)).size).toBe(20000);
  server.stop(true);
});
