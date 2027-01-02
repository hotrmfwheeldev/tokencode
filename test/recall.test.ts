import { afterAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { active, startServer, stopServer } from "../src/launcher";
import { aside, forget, hasRead, keep, recall, recallArgs, tidy } from "../src/recall";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode-recall-")), before = process.env.TOKENCODE_HOME;
process.env.TOKENCODE_HOME = home;
const dir = path.join(home, "read"), script = path.join(home, "server.ts"), model = path.join(home, "a.gguf"), other = path.join(home, "b.gguf");
for (const f of [model, other]) fs.writeFileSync(f, "GGUF");
// A stand-in llama-server: saves and loads one chat as a file, and refuses broken ones.
fs.writeFileSync(script, `import fs from "node:fs"; const a = process.argv, at = (f) => a[a.indexOf(f) + 1];
Bun.serve({ port: Number(at("--port")), async fetch(req) {
  const u = new URL(req.url);
  if (u.pathname === "/health") return new Response("");
  if (!u.pathname.startsWith("/slots/0")) return Response.json({ data: [{ id: "m" }] });
  const file = at("--slot-save-path") + "/" + (await req.json()).filename;
  if (u.searchParams.get("action") === "save") { fs.writeFileSync(file, "4321"); return Response.json({ n_saved: 4321 }); }
  const n = Number(fs.readFileSync(file, "utf8"));
  return n ? Response.json({ n_restored: n }) : new Response("bad", { status: 400 });
} });`);
const probe = Bun.serve({ port: 0, fetch: () => new Response() }), port = String(probe.port);
probe.stop(true);
const start = (file = model, kind = "q8_0") => startServer({ engine: "local", profile: "m", base: `http://127.0.0.1:${port}/v1`, command: [process.execPath, script, "-m", file, "--port", port, "-ctk", kind, ...recallArgs()] });
const files = () => fs.readdirSync(dir).filter((n) => n.endsWith(".bin"));
beforeEach(async () => { await stopServer(); fs.rmSync(dir, { recursive: true, force: true }); });
afterAll(async () => { await stopServer(); if (before === undefined) delete process.env.TOKENCODE_HOME; else process.env.TOKENCODE_HOME = before; });

test("what was read of a chat survives the end of the engine, and only for the same model", async () => {
  await start();
  hasRead("one", 2000);
  expect(await keep()).toBe(false); // quickly read again
  hasRead("one", 5000);
  await stopServer(); // another model, another context size, or the end of tokencode
  expect(files()).toHaveLength(1);
  if (process.platform !== "win32") expect(fs.statSync(path.join(dir, files()[0]!)).mode & 0o777).toBe(0o600);
  await start();
  expect(await recall("two")).toBe(0);
  expect(await recall("one")).toBe(4321);
  expect(await recall("one")).toBe(0); // the engine has it
  expect(await keep()).toBe(false); // nothing new
  hasRead("one", 0); // a message begins
  hasRead("one", 9000);
  expect(await keep()).toBe(true);
  hasRead("two", 0);
  expect(await keep()).toBe(false);
  await stopServer();
  await start(other);
  expect(await recall("one")).toBe(0);
  await stopServer();
  await start(model, "f16");
  expect(await recall("one")).toBe(0);
}, 30_000);

test("a broken file is dropped, and a deleted chat leaves nothing behind", async () => {
  await start();
  for (const chat of ["one", "one-more"]) { hasRead(chat, 5000); expect(await keep()).toBe(true); }
  fs.writeFileSync(path.join(dir, files().find((n) => n.startsWith("one."))!), "no");
  expect(await recall("one")).toBe(0);
  expect(files()).toHaveLength(1);
  hasRead("one", 5000);
  await keep();
  forget("one");
  expect(files().map((n) => n.split(".")[0])).toEqual(["one-more"]);
  expect(await recall("../one-more")).toBe(0);
  await active()!.child.kill();
  hasRead("one-more", 50_000);
  await stopServer(); // the engine is gone: nothing to save, and no waiting
}, 30_000);

test("the engine still starts for a Windows user whose name llama.cpp cannot read", () => {
  process.env.TOKENCODE_HOME = path.join(home, "Jürgen");
  expect(recallArgs(true)).toEqual([]);
  expect(recallArgs(false)).toEqual(["--slot-save-path", path.join(home, "Jürgen", "read")]);
  process.env.TOKENCODE_HOME = home;
});

test("the oldest files go when they take too much", () => {
  recallArgs();
  for (const [i, n] of ["old", "mid", "new"].entries()) { fs.writeFileSync(path.join(dir, `${n}.x.bin`), "x".repeat(100)); fs.utimesSync(path.join(dir, `${n}.x.bin`), 1000 + i, 1000 + i); }
  tidy("", 250);
  expect(files().sort()).toEqual(["mid.x.bin", "new.x.bin"]);
  tidy("mid.x.bin", 50);
  expect(files()).toEqual(["mid.x.bin"]);
});

test("something else can be read in between, and the chat comes back", async () => {
  await start();
  let seen = "";
  const other = async () => { hasRead("aside", 500); seen = files().join(); return 1; };
  expect(await aside("one", 9000, other, 0)).toBe(1);
  expect(seen).toContain("one."); // saved before
  hasRead("one", 0); // the engine has it again, so nothing is loaded a second time
  expect(await recall("one")).toBe(0);
  expect(await aside("short", 1000, other, 0)).toBe(1); // read again quickly
  expect(files()).toHaveLength(1);
  await stopServer();
  // no place to save a long chat: then it is left alone
  await startServer({ engine: "local", profile: "m", base: `http://127.0.0.1:${port}/v1`, command: [process.execPath, script, "-m", model, "--port", port] });
  expect(await aside("one", 50_000, other, 0)).toBe(0);
  expect(await aside("one", 5000, other, 0)).toBe(1);
  await stopServer();
  expect(await aside("one", 50_000, other, 0)).toBe(1); // an engine that somebody else started
});
