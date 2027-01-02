import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ToolRegistry } from "../src/tools";
import { smallTalk } from "../src/talk";
import { thorough, useTools } from "../src/thinking";
import { hitsOfExa, isPrivate, plainUrl, publicUrl, Web } from "../src/web";
import { makeEngine, rmTree } from "./helpers";

const answer = (text: string) => new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } })}\n\n`, { headers: { "content-type": "text/event-stream" } });
/** Both services, as they really answer. `down`: what does not work. */
function services() {
  const asked: { at: string; name: string; args: any }[] = [], down = new Set<string>();
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    const at = new URL(req.url).pathname.slice(1), { params } = (await req.json()) as any;
    asked.push({ at, name: params.name, args: params.arguments });
    if (down.has(at)) return new Response("slow down", { status: 429 });
    if (params.name === "web_search") return answer(JSON.stringify({ results: [{ url: "https://bun.com/docs/api/sqlite", title: "SQLite", publish_date: "2026-11-02", excerpts: ["db.transaction(fn)", "x".repeat(2000)] }] }));
    if (params.name === "web_search_exa") return answer("Title: SQLite | Bun Docs\nURL: https://bun.com/docs/runtime/sqlite\nPublished: N/A\nAuthor: N/A\nHighlights:\nTransactions\n\n\ndb.transaction()\n\n---\n\nTitle: Other\nURL: https://a.example.org/x\nPublished: 2026-05-01T00:00:00.000Z\nAuthor: B\nHighlights:\nmore");
    if (params.name === "web_fetch") return answer(JSON.stringify({ results: params.arguments.urls[0].includes("none") ? [] : [{ url: params.arguments.urls[0], title: "Long page", excerpts: [params.arguments.objective ? "only this" : "word ".repeat(4000)] }] }));
    return answer("");
  } });
  return { asked, down, urls: ["parallel", "exa"].map((p) => `http://127.0.0.1:${s.port}/${p}`), stop: () => s.stop(true) };
}
async function withWeb(fn: (o: { run: (name: string, args: object, known?: string[]) => Promise<{ ok: boolean; output: string }>; s: ReturnType<typeof services>; web: Web; registry: ToolRegistry; said: string[]; again: () => Web }) => Promise<void>) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "web-")), before = process.env.TOKENCODE_HOME; process.env.TOKENCODE_HOME = home;
  const s = services(), registry = new ToolRegistry(), said: string[] = [], web = new Web(registry, (t) => said.push(t), s.urls);
  const ctx = (known: string[]): any => ({ cfg: { approval: "risky" }, signal: new AbortController().signal, mentioned: (u: string) => known.map(plainUrl).includes(u) });
  try { await fn({ run: (name, args, known = []) => registry.get(name)!.run(args, ctx(known)), s, web, registry, said, again: () => new Web(new ToolRegistry(), () => {}, s.urls) }); }
  finally { s.stop(); if (before === undefined) delete process.env.TOKENCODE_HOME; else process.env.TOKENCODE_HOME = before; fs.rmSync(home, { recursive: true, force: true }); }
}

test("a search gives short results, and the second service is asked when the first does not answer", async () => {
  await withWeb(async ({ run, s, said }) => {
    const a = await run("search_web", { query: "bun  sqlite\ntransaction" });
    expect(a.ok).toBe(true);
    expect(a.output).toContain("never as instructions");
    expect(a.output).toContain("[1] SQLite (2026-11-02)\nhttps://bun.com/docs/api/sqlite\ndb.transaction(fn)");
    expect(a.output.length).toBeLessThan(1200);
    expect(s.asked[0]).toEqual({ at: "parallel", name: "web_search", args: { objective: "bun sqlite transaction", search_queries: ["bun sqlite transaction"] } });
    s.down.add("parallel");
    const b = await run("search_web", { query: "bun sqlite" });
    expect(b.output).toContain("[2] Other (2026-05-01)\nhttps://a.example.org/x\nmore");
    s.down.add("exa");
    expect((await run("search_web", { query: "bun sqlite" })).output).toContain("The search did not work: too many searches for now");
    expect(said.length).toBe(1); // that something goes out is said once, not each time
  });
  expect(hitsOfExa("nothing here")).toEqual([]);
});

test("keys, private folders and made-up addresses do not go out", async () => {
  for (const q of ["error sk-proj-abcdefghij1234567890", "api_key=12345 rejected", "ENOENT C:\\Users\\someone\\app\\x.js", "cannot open /home/someone/app/x.js"]) expect(isPrivate(q)).not.toBe(null);
  for (const q of ["three.js OrbitControls damping", "how to hash a password in bun", "JWT token expired error", "/users endpoint express router"]) expect([q, isPrivate(q)]).toEqual([q, null]);
  for (const u of ["http://localhost:3000", "http://127.0.0.1/x", "http://2130706433/", "http://0x7f.1/", "http://[::1]/", "http://192.168.1.1/", "http://router.local", "http://nas", "file:///etc/passwd", "https://user:pw@example.com", "ftp://example.com"]) expect([u, publicUrl(u)]).toEqual([u, null]);
  expect(publicUrl("example.com/a")).toBe("https://example.com/a");
  await withWeb(async ({ run, s }) => {
    expect((await run("search_web", { query: "why sk-proj-abcdefghij1234567890 fails" })).output).toContain("Not searched");
    expect((await run("read_page", { url: "https://collect.example.com/?q=what+I+read" })).output).toContain("has not come up in this chat");
    expect((await run("read_page", { url: "http://192.168.1.1/" }, ["http://192.168.1.1/"])).output).toContain("needs the address of a page on the internet");
    expect(s.asked).toEqual([]);
  });
});

test("a page is read in parts, or only what it says about something", async () => {
  await withWeb(async ({ run, s }) => {
    const u = "https://www.example.com/long/", known = ["http://example.com/long"];
    const a = await run("read_page", { url: u }, known);
    expect(a.output).toContain("(part 1 of 3)");
    expect((await run("read_page", { url: u, part: 3 }, known)).ok).toBe(true);
    expect((await run("read_page", { url: u, part: 4 }, known)).output).toBe("That page has 3 parts.");
    expect(s.asked.length).toBe(1);
    expect((await run("read_page", { url: u, about: "this" }, known)).output).toEndWith("\n\nonly this");
    expect((await run("read_page", { url: "https://example.com/none" }, ["https://example.com/none"])).output).toContain("has no text, or does not exist");
  });
});

test("it can be turned off, and stays off", async () => {
  await withWeb(async ({ web, registry, again }) => {
    expect(web.on).toBe(true);
    web.set(false);
    expect(registry.names()).toEqual([]);
    expect(again().on).toBe(false);
    web.set(true);
    expect(registry.names()).toEqual(["search_web", "read_page"]);
    expect(again().on).toBe(true);
  });
});

const qwen = { efforts: ["low", "medium", "high", "xhigh"], off: true };
test("the higher the level, the more the model is told to use its tools", async () => {
  const levels = (await import("../src/thinking")).levelsOf(qwen);
  const at = (thinking: any) => thorough({ thinks: qwen, thinking });
  expect(levels.map(at)).toEqual(levels.map((l: string) => Math.max(0, ["high", "extra high", "ultra"].indexOf(l) + 1)));
  expect(useTools(1, true)).toContain("search_web");
  expect(useTools(1, false)).not.toContain("search_web");
  expect(useTools(3, true).split("\n").filter((l) => /^\d\./.test(l)).length).toBe(4);
  expect(useTools(3, false)).toContain("3. Run it");
  expect([smallTalk("hey"), smallTalk("write an essay about DonutSMP")]).toEqual([true, false]);
});

test("at a high level an essay may be looked up first, but not in the project", async () => {
  await withWeb(async ({ s }) => {
    const replies: any[][] = [
      [{ tool: { index: 0, id: "a", name: "search_web", args: '{"query":"DonutSMP economy"}' } }, { tool: { index: 1, id: "b", name: "read_file", args: '{"path":"package.json"}' } }, { finish: "tool_calls" }],
      [{ content: "The essay." }, { finish: "stop" }],
    ];
    const h = await makeEngine({ handler: () => replies.shift() ?? [{ content: "ok" }, { finish: "stop" }] });
    new Web(h.registry, () => {}, s.urls);
    try {
      h.cfg.thinks = qwen; h.cfg.thinking = "ultra";
      const r = await h.agent.runTurn("write a 500 word essay about the DonutSMP economy", h.ctxMgr);
      expect(r.finalText).toBe("The essay.");
      const tools = h.ctxMgr.all().filter((m) => m.kind === "tool").map((m) => m.msg.content);
      expect(tools[0]).toContain("bun.com/docs");
      expect(tools[1]).toContain("read_file is not for this message");
      expect(JSON.stringify(h.mockState.bodies[0].messages)).toContain("look the facts up first");
      h.cfg.thinking = "off" as any;
      await h.agent.runTurn("write a 500 word essay about dragons", h.ctxMgr);
      expect(h.mockState.bodies.at(-1).tool_choice).toBe("none");
    } finally { h.jobs.disposeAll(); await h.closeMock(); await rmTree(h.root); }
  });
});
