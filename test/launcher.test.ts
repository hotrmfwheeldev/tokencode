import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config";
import { choices, selectModel } from "../src/engines";
import { active, stopServer } from "../src/launcher";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode-launch-"));
const server = path.join(dir, "server.ts");
// A stand-in model server: says "loading" for a moment, then reports its model and context size.
fs.writeFileSync(server, `const [port, id, ctx] = process.argv.slice(2); const t = Date.now();
Bun.serve({ port: Number(port), fetch(req) {
  const p = new URL(req.url).pathname;
  if (p === "/health") return new Response("", { status: Date.now() - t < 700 ? 503 : 200 });
  if (p === "/props") return Response.json({ default_generation_settings: { n_ctx: Number(ctx) } });
  return Response.json({ data: [{ id }] });
} });`);
afterAll(stopServer);

test("choosing a profile starts it, waits for loading, and replaces the previous one", async () => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port;
  probe.stop(true);
  const cmd = (id: string, ctx: number) => `'${process.execPath}' '${server}' ${port} ${id} ${ctx}`;
  const cfg = loadConfig(dir, {
    engines: { mine: { url: `http://localhost:${port}/v1`, models: { small: cmd("a.gguf", 8192), big: cmd("b.gguf", 32768), broken: "echo no such model >&2; exit 3" } } },
  }).config;

  const before = (await choices(cfg)).find((e) => e.name === "mine")!;
  expect(before.models).toEqual(["small", "big", "broken"]);
  expect(await selectModel(cfg, "mine", "small")).toEqual({ model: "a.gguf", context: 8192 });
  const first = active()!.child;
  expect(await selectModel(cfg, "mine", "big")).toEqual({ model: "b.gguf", context: 32768 });
  expect(first.exitCode !== null || first.signalCode !== null).toBe(true);
  expect(active()!.profile).toBe("big");
  await expect(selectModel(cfg, "mine", "broken")).rejects.toThrow("no such model");
  expect(active()).toBeNull();
}, 30_000);

test("refuses to use a server it did not start in place of your settings", async () => {
  const other = Bun.serve({ port: 0, fetch: () => Response.json({ data: [{ id: "x" }] }) });
  const cfg = loadConfig(dir, { engines: { mine: { url: `http://localhost:${other.port}/v1`, models: { p: "true" } } } }).config;
  await expect(selectModel(cfg, "mine", "p")).rejects.toThrow("did not start");
  other.stop(true);
});
