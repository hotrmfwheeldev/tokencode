import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startGui, WebUI } from "../src/gui";
import { handleCommand } from "../src/commands";
import { EditLog } from "../src/undo";
import { makeEngine, rmTree, type EngineHandle } from "./helpers";

let h: EngineHandle;
let home: string | undefined;
/** Each entry is one model reply: tool calls, or null for a final answer. */
let script: ([name: string, args: object][] | null)[];
const file = (p: string) => path.join(h.root, p);
const read = (p: string) => fs.readFileSync(file(p), "utf8");

beforeEach(async () => {
  home = process.env.TOKENCODE_HOME;
  process.env.TOKENCODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode-home-"));
  script = [];
  h = await makeEngine({
    handler: () => {
      const calls = script.shift();
      if (!calls) return [{ content: "ok" }, { finish: "stop" }];
      return [...calls.map(([name, args], index) => ({ tool: { index, id: `c${index}${script.length}`, name, args: JSON.stringify(args) } })), { finish: "tool_calls" }];
    },
  });
});
afterEach(async () => {
  h.jobs.disposeAll();
  await h.closeMock();
  await rmTree(h.root);
  await rmTree(process.env.TOKENCODE_HOME!);
  if (home === undefined) delete process.env.TOKENCODE_HOME;
  else process.env.TOKENCODE_HOME = home;
});
const task = (...steps: typeof script) => { script = [...steps, null]; return h.agent.runTurn("go", h.ctxMgr); };

test("undo restores exact bytes, removes created files and folders, and tells the model", async () => {
  const bytes = Buffer.from([0x61, 0xff, 0x0d, 0x0a, 0x62]); // not valid UTF-8
  fs.writeFileSync(file("odd.txt"), bytes);
  const util = read("src/util.ts");
  await task(
    [["edit_file", { path: "odd.txt", old_string: "b", new_string: "c" }], ["edit_file", { path: "new/a/x.ts", content: "x" }], ["edit_file", { path: "new/b/y.ts", content: "y" }]],
    [["edit_file", { path: "src/util.ts", content: "one" }]],
    [["edit_file", { path: "src/util.ts", content: "two" }]],
  );
  expect(read("src/util.ts")).toBe("two");
  await task(); // a question without edits keeps the undo
  expect(h.agent.undoable()!.files.length).toBe(4);
  h.agent.undo(h.ctxMgr);
  expect(fs.readFileSync(file("odd.txt")).equals(bytes)).toBe(true);
  expect(read("src/util.ts")).toBe(util);
  expect(fs.existsSync(file("new"))).toBe(false);
  expect(h.ctxMgr.messages().at(-1)!.content).toContain("the user undid your edits");
  expect(h.agent.undoable()).toBeNull();
  expect(() => h.agent.undo(h.ctxMgr)).toThrow("no edits");
});

test("later changes by the user are kept; formatter changes during the task are undone", async () => {
  const index = read("src/index.ts");
  await task(
    [["edit_file", { path: "src/index.ts", content: "a" }], ["edit_file", { path: "src/util.ts", content: "b" }], ["edit_file", { path: "d/new.ts", content: "c" }]],
    [["run_shell", { command: "echo formatted >> src/index.ts" }]],
  );
  fs.writeFileSync(file("src/util.ts"), "mine");
  fs.writeFileSync(file("d/other.ts"), "mine");
  expect(h.agent.undoable()!.files.filter((f) => f.changed).map((f) => f.path)).toEqual([path.join("src", "util.ts")]);
  expect(h.agent.undo(h.ctxMgr)).toContain("Left alone");
  expect(read("src/index.ts")).toBe(index);
  expect(read("src/util.ts")).toBe("mine");
  expect(fs.readdirSync(file("d"))).toEqual(["other.ts"]);
});

test("undo never writes through a link placed after the task", async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode-out-"));
  fs.writeFileSync(path.join(outside, "util.ts"), "b");
  await task([["edit_file", { path: "src/util.ts", content: "b" }]]);
  fs.rmSync(file("src"), { recursive: true });
  fs.symlinkSync(outside, file("src"));
  h.agent.undo(h.ctxMgr);
  expect(fs.readFileSync(path.join(outside, "util.ts"), "utf8")).toBe("b");
  await rmTree(outside);
});

test("a file edited through a link and directly counts once", () => {
  fs.symlinkSync(file("src"), file("alias"));
  const before = fs.readFileSync(file("src/util.ts"));
  const log = new EditLog(h.root);
  log.record(file("alias/util.ts"), before);
  fs.writeFileSync(file("src/util.ts"), "1");
  log.record(file("src/util.ts"), Buffer.from("1"));
  fs.writeFileSync(file("src/util.ts"), "2");
  log.settle();
  expect(log.size).toBe(1);
  log.undo();
  expect(fs.readFileSync(file("src/util.ts")).equals(before)).toBe(true);
});

test("a cancelled task can be undone, and /undo works in the terminal", async () => {
  const util = read("src/util.ts");
  script = [[["edit_file", { path: "src/util.ts", content: "b" }]], [["run_shell", { command: "sleep 20" }]]];
  const run = h.agent.runTurn("go", h.ctxMgr);
  while (read("src/util.ts") !== "b") await Bun.sleep(10);
  await Bun.sleep(100);
  expect(h.agent.undoable()).toBeNull(); // still running
  h.agent.cancel();
  await run;
  await handleCommand("/undo", { ui: h.ui, agent: h.agent, ctx: h.ctxMgr } as any);
  expect(read("src/util.ts")).toBe(util);
  expect(h.ui.events.join()).toContain("Undid edits");
});

test("browser: undo needs the id of the task that was shown", async () => {
  const util = read("src/util.ts");
  const url = new URL(startGui(new WebUI(), { root: h.root, port: 0, cfg: h.cfg, ctx: h.ctxMgr, agent: h.agent, jobs: h.jobs } as any));
  const headers = { "x-token": url.searchParams.get("t")! };
  const get = async () => (await (await fetch(`${url.origin}/undo`, { headers })).json()) as any;
  const post = (id: string) => fetch(`${url.origin}/undo`, { method: "POST", headers, body: JSON.stringify({ id }) });
  expect(await get()).toBeNull();
  await task([["edit_file", { path: "src/util.ts", content: "b" }]]);
  const first = (await get()).id;
  await task([["edit_file", { path: "src/util.ts", content: "c" }]]);
  expect((await post(first)).status).toBe(409);
  expect(read("src/util.ts")).toBe("c");
  expect((await post((await get()).id)).status).toBe(200);
  expect(read("src/util.ts")).toBe("b"); // one task back
  expect(util).not.toBe("b");
  expect(await get()).toBeNull();
});
