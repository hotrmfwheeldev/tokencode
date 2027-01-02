import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config";
import { ContextManager } from "../src/context";
import { startGui, WebUI } from "../src/gui";
import { createLogger } from "../src/log";

test("chats are per project, survive switching, and only known folders open", async () => {
  process.env.TOKENCODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode-home-"));
  const [one, two, three] = [1, 2, 3].map(() => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tokencode-proj-"))));
  const cfg = loadConfig(one).config;
  const ctx = new ContextManager(cfg, createLogger(null, "t"));
  const ui = new WebUI();
  const opened: string[] = [];
  const agent = { async runTurn(text: string) { ctx.addUser(text); if (text === "wait") await Bun.sleep(400); ui.streamDelta("hel"); ui.streamDelta("lo"); return {}; }, cancel() {} };
  const url = new URL(startGui(ui, { root: one, port: 0, cfg, ctx, agent, openProject: async (r: string) => void opened.push(r) } as any));
  const headers = { "x-token": url.searchParams.get("t")!, "content-type": "application/json" };
  const post = (p: string, b: object) => fetch(url.origin + p, { method: "POST", headers, body: JSON.stringify(b) });
  const chats = async () => (await (await fetch(url.origin + "/chats", { headers })).json()) as any;

  await post("/send", { text: "first question" });
  await Bun.sleep(100);
  const saved = (await chats()).projects[0].chats[0];
  expect(saved.title).toBe("first question");

  expect((await post("/chat/new", { root: two })).status).toBe(400); // not added yet
  expect((await post("/project/add", { path: two })).status).toBe(200);
  expect(opened).toEqual([two]);
  expect(ctx.messages().length).toBe(0);

  // while a task runs, a project is only added to the list
  await post("/send", { text: "wait" });
  expect((await post("/project/add", { path: three })).status).toBe(200);
  expect((await post("/project/add", { path: path.join(three, "nowhere") })).status).toBe(400);
  expect((await chats()).projects.map((p: any) => p.root)).toEqual([two, three, one]);
  expect(ui.transcript().join()).toContain("was added to your projects");
  expect((await post("/chat/new", { root: three })).status).toBe(409);
  expect(opened).toEqual([two]);
  await Bun.sleep(500);

  await post("/chat/open", { id: saved.id });
  expect(opened).toEqual([two, one]);
  expect(ctx.messages()[0].content).toBe("first question");
  expect(ui.transcript().join()).toContain('"text":"hello"');

  await post("/chat/delete", { id: saved.id });
  expect((await chats()).projects.flatMap((p: any) => p.chats.map((c: any) => c.title))).toEqual(["wait"]);
  delete process.env.TOKENCODE_HOME;
});
