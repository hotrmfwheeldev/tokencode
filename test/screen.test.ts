import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { startGui, WebUI } from "../src/gui";
import { isLocal, judge, ScreenControl } from "../src/screen";
import type { ScreenDriver } from "../src/screen/driver";
import { readSteps } from "../src/screen/steps";
import { fileUrl, roughCutTool, speech } from "../src/tools/cut";
import { makeEngine, rmTree, type EngineHandle } from "./helpers";

class FakeDesktop implements ScreenDriver {
  ops: string[] = [];
  closed = false;
  at: any = { title: "Untitled - Notepad", app: "notepad", name: "", kind: "Edit" };
  fail: Record<string, string> = {};
  args: any[] = [];
  elements: any[] = [{ id: 1, kind: "Button", name: "Save" }];
  /** when a control appears, in calls of find */
  after = 0;
  async call(op: string, args: any = {}, signal?: AbortSignal) {
    if (signal?.aborted) throw new Error("cancelled");
    this.ops.push(op);
    this.args.push(args);
    if (this.fail[op]) throw new Error(this.fail[op]);
    if (op === "resolve") return { ...this.at };
    if (op === "look") return { title: "Untitled - Notepad", app: "notepad", windows: ["Paint"], elements: this.elements, ...(args.image === true || (args.image === "few" && this.elements.length < 4) ? { image: "AAAA" } : {}) };
    if (op === "find") return { found: this.after-- > 0 ? 0 : 7 };
    return {};
  }
  close() { this.closed = true; }
}
async function setup(replies: object[][], fn: (h: EngineHandle, d: FakeDesktop, s: ScreenControl) => Promise<void>) {
  const h = await makeEngine({
    handler: () => {
      const calls = replies.shift();
      return calls ? [...calls.map((args: any, index) => ({ tool: { index, id: `c${replies.length}${index}`, name: args.steps ? "screen_do" : "screen_look", args: JSON.stringify(args) } })), { finish: "tool_calls" }] : [{ content: "ok" }, { finish: "stop" }];
    },
  });
  const d = new FakeDesktop(), s = new ScreenControl(h.registry, h.cfg, async () => d);
  try { await fn(h, d, s); } finally { h.jobs.disposeAll(); await h.closeMock(); await rmTree(h.root); }
}
const lastTool = (h: EngineHandle) => h.ctxMgr.all().filter((m) => m.kind === "tool").at(-1)!.msg.content;

test("tools exist only while screen control is on", async () => {
  await setup([], async (h, d, s) => {
    expect(h.registry.names()).not.toContain("screen_do");
    await s.enable();
    expect(h.registry.names()).toEqual(expect.arrayContaining(["screen_look", "screen_do", "rough_cut"]));
    s.disable();
    expect(d.closed).toBe(true);
    expect(h.registry.names()).not.toContain("screen_do");
  });
});

test("only a model on this computer may see the screen", async () => {
  for (const e of ["http://localhost:8080/v1", "http://127.0.0.1:1/v1", "http://[::1]:1/v1"]) expect(isLocal(e)).toBe(true);
  for (const e of ["https://api.example.com/v1", "http://localhost.example.com/v1", "http://192.168.1.5/v1"]) expect(isLocal(e)).toBe(false);
  await setup([], async (h, _d, s) => {
    h.cfg.endpoint = "https://api.example.com/v1/chat/completions";
    await expect(s.enable()).rejects.toThrow("on this computer");
    expect(s.on).toBe(false);
  });
});

test("many steps run in one call; only the newest picture is kept and none is saved", async () => {
  const steps = [{ do: "open", app: "notepad" }, { do: "type", text: "hi" }, { do: "key", keys: "ctrl+s" }];
  await setup([[{ steps }], [{}]], async (h, d, s) => {
    h.cfg.vision = true;
    await s.enable();
    d.ops = [];
    await h.agent.runTurn("write hi", h.ctxMgr);
    expect(d.ops).toEqual(["begin", "open", "resolve", "type", "resolve", "key", "look", "look"]);
    expect(h.mockState.count).toBe(3);
    const pictures = (b: any) => JSON.stringify(b).split("data:image/jpeg").length - 1;
    expect(h.mockState.bodies.map(pictures)).toEqual([0, 1, 1]);
    expect(JSON.stringify(h.ctxMgr.snapshot())).not.toContain("data:image");
  });
});

test("a failed step stops the rest, and the user moving the mouse ends it", async () => {
  await setup([[{ steps: [{ do: "click", id: 9 }, { do: "type", text: "x" }] }]], async (h, d, s) => {
    await s.enable();
    d.fail.click = "there is no control 9; look again";
    await h.agent.runTurn("go", h.ctxMgr);
    expect(lastTool(h)).toContain("step 1 (click) failed");
    expect(lastTool(h)).toContain("1 later steps were not run");
    expect(d.ops).not.toContain("type");
  });
  await setup([[{ steps: [{ do: "type", text: "x" }] }]], async (h, d, s) => {
    await s.enable();
    d.fail.resolve = "USER_TOOK_OVER";
    await h.agent.runTurn("go", h.ctxMgr);
    expect(lastTool(h)).toContain("the user moved the mouse");
  });
});

test("a control is named, waited for, and typed into", async () => {
  await setup([[{ steps: [{ do: "open", url: "example.com", app: "firefox" }, { do: "type", name: "Search", text: "tea\n", clear: true }, { do: "click", name: "Green tea" }] }]], async (h, d, s) => {
    await s.enable();
    d.ops = []; d.args = []; d.after = 2;
    await h.agent.runTurn("find tea", h.ctxMgr);
    expect(d.ops).toEqual(["begin", "open", "find", "find", "find", "resolve", "click", "resolve", "key", "resolve", "type", "find", "resolve", "click", "look"]);
    expect(d.args[6]).toMatchObject({ id: 7 });
    expect(d.args[10]).toEqual({ text: "tea\n" });
    expect(lastTool(h)).toContain("3 of 3 steps done");
  });
  await setup([[{ steps: [{ do: "click", name: "Nowhere", ms: 200 }] }]], async (h, d, s) => {
    await s.enable();
    d.after = 99;
    await h.agent.runTurn("go", h.ctxMgr);
    expect(lastTool(h)).toContain('there is no control called "Nowhere"');
    expect(d.ops).not.toContain("click");
  });
});

test("only what changed is listed, a picture comes when there is little to list, and thinking between steps is short", async () => {
  const many = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, kind: "Button", name: `B${i}` })), steps = [{ do: "key", keys: "tab" }];
  await setup([[{}], [{ steps }], [{ steps }], [{}]], async (h, d, s) => {
    h.cfg.vision = true;
    h.cfg.thinks = { efforts: [], off: true };
    await s.enable();
    d.elements = many;
    const call = d.call.bind(d);
    d.call = async (op, args, signal) => {
      if (op === "key") d.elements = d.elements === many ? [...many.slice(1), { id: 40, kind: "Edit", name: "Name", value: "Ann", focused: true }] : [{ id: 1, kind: "Button", name: "Save" }];
      return call(op, args, signal);
    };
    await h.agent.runTurn("go", h.ctxMgr);
    const said = h.ctxMgr.all().filter((m) => m.kind === "tool").map((m) => m.msg.content);
    expect(said[0]).toContain('[30] Button "B29"');
    expect(said[1]).toContain('29 controls are as before. Gone: 1. New or changed:\n[40] Edit "Name" = "Ann" (focused)');
    expect(said[1]).not.toContain("B5");
    expect(said[2]).toContain('Controls, by id:\n[1] Button "Save"'); // another screen: all of it
    const pictures = h.mockState.bodies.map((b: any) => JSON.stringify(b.messages.at(-1)).includes("data:image/jpeg"));
    expect(pictures).toEqual([false, true, false, true, true]); // asked for, not needed, little to list, asked for
    expect(h.mockState.bodies.map((b: any) => b.thinking_budget_tokens)).toEqual([undefined, 200, 200, 200, 200]);
  });
});

test("risky steps ask, and are not done without a yes", async () => {
  await setup([[{ steps: [{ do: "click", id: 1 }] }]], async (h, d, s) => {
    await s.enable();
    d.at = { title: "Mail", app: "olk", name: "Send", kind: "Button" };
    const asked: string[] = [];
    (h.ui as any).approve = async (c: string, why: string) => (asked.push(`${c} / ${why}`), false);
    await h.agent.runTurn("go", h.ctxMgr);
    expect(asked).toEqual(['Click "Send" in Mail / presses "Send"']);
    expect(d.ops).not.toContain("click");
    expect(lastTool(h)).toContain("did not approve");
  });
});

test("judge", () => {
  const click = (name: string, kind = "Button") => judge({ do: "click", id: 1 }, { name, kind, title: "x", app: "x" });
  for (const n of ["Send", "Delete", "Buy now", "Don't Save", "Don’t save", "Uninstall", "Sign out"]) expect(click(n)?.ask).toBeTruthy();
  for (const n of ["File", "Save", "Ripple Delete", "Export", "OK", "Sender"]) expect(click(n)).toBeUndefined();
  expect(click("Delete old files from March", "ListItem")).toBeUndefined();
  expect(judge({ do: "click", id: 1 }, { own: true })?.deny).toBeTruthy();
  expect(judge({ do: "click", id: 1 }, { title: "tokencode control: shop - Google Chrome" })?.deny).toBeTruthy();
  expect(judge({ do: "type", text: "x" }, { password: true })?.deny).toBeTruthy();
  expect(judge({ do: "type", text: "dir" }, { app: "WindowsTerminal" })?.ask).toBeTruthy();
  expect(judge({ do: "type", text: "powershell -c x" }, { app: "SearchHost" })?.ask).toBeTruthy();
  expect(judge({ do: "type", text: "Title card" }, { app: "Adobe Premiere Pro" })).toBeUndefined();
  expect(judge({ do: "key", keys: "Win + R" }, {})?.ask).toBeTruthy();
  expect(judge({ do: "key", keys: "enter" }, { app: "Slack" })?.ask).toBeTruthy();
  expect(judge({ do: "key", keys: "enter" }, { app: "notepad" })).toBeUndefined();
  expect(judge({ do: "key", keys: "delete" }, { app: "explorer" })?.ask).toBeTruthy();
});

test("browser switch turns it on and off", async () => {
  await setup([], async (h, _d, s) => {
    const url = new URL(startGui(new WebUI(), { root: h.root, port: 0, cfg: h.cfg, ctx: h.ctxMgr, agent: h.agent, jobs: h.jobs, screen: s } as any));
    const headers = { "x-token": url.searchParams.get("t")! };
    const set = (on: boolean) => fetch(`${url.origin}/screen`, { method: "POST", headers, body: JSON.stringify({ on }) });
    expect((await set(true)).status).toBe(200);
    expect(await (await fetch(`${url.origin}/screen`, { headers })).json()).toEqual({ available: true, on: true, vision: false });
    await set(false);
    expect(s.on).toBe(false);
  });
});

test("speech keeps the parts between silences", () => {
  const report = "silence_start: 2\nsilence_end: 4 | silence_duration: 2\nsilence_start: 7\nsilence_end: 10 | x";
  expect(speech(report, 0, 10, 0.1)).toEqual([[0, 2.1], [3.9, 7.1]]);
  expect(speech("silence_start: 0\nsilence_end: 1", 0, 3, 0.1)).toEqual([[0.9, 3]]);
  expect(speech("silence_start: 0", 0, 3, 0.1)).toEqual([]);
  expect(speech("", 1, 3, 0.1)).toEqual([[1, 3]]);
  expect(fileUrl("C:\\My clips\\a#1.mp4")).toBe("file://localhost/C%3A/My%20clips/a%231.mp4");
});

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))("rough_cut removes silence and renders the same length", async () => {
  await setup([], async (h) => {
    const clip = path.join(h.root, "talk one.mp4");
    // 2 s of tone, 2 s of silence, 2 s of tone
    const made = Bun.spawnSync(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=s=320x180:r=30000/1001:d=6", "-f", "lavfi", "-i", "aevalsrc='if(between(t,2,4),0,0.4*sin(880*t))':d=6:s=48000:c=stereo", "-shortest", "-pix_fmt", "yuv420p", clip]);
    expect(made.exitCode).toBe(0);
    const ctx: any = { root: h.root, cfg: h.cfg, signal: new AbortController().signal, markRepoDirty() {} };
    const r = await roughCutTool.run({ clips: [{ path: "talk one.mp4" }], remove_silence: true, render: true }, ctx);
    expect(r.output).toContain("2 cuts, 6.0 s down to 4.2 s");
    const xml = fs.readFileSync(path.join(h.root, "rough-cut.xml"), "utf8");
    expect(xml.match(/<clipitem /g)!.length).toBe(6); // 2 cuts x (video + left + right)
    expect(xml).toContain("<timebase>30</timebase><ntsc>TRUE</ntsc>");
    expect(xml).toContain("talk%20one.mp4");
    const length = Number(Bun.spawnSync(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path.join(h.root, "rough-cut.mp4")]).stdout.toString());
    expect(Math.abs(length - 4.2)).toBeLessThan(0.15);
    expect((await roughCutTool.run({ clips: [{ path: "talk one.mp4", start: 1, end: 2 }] }, ctx)).output).toContain("rough-cut-2.xml");
    expect((await roughCutTool.run({ clips: [{ path: "../x.mp4" }] }, ctx)).ok).toBe(false);
    expect(fs.readdirSync(h.root).some((f) => f.includes("filter"))).toBe(false);
  });
}, 30_000);

test("steps are read as plain sentences, and nothing is done when one is not clear", async () => {
  const of = (...steps: string[]) => (readSteps(steps) as any).steps;
  expect(of("open https://shop.com in Firefox", 'type "green tea" into search box and press enter', 'click "Save and open" and press ctrl-s')).toEqual([{ do: "open", url: "https://shop.com", app: "Firefox" }, { do: "type", text: "green tea\n", name: "search" }, { do: "click", name: "Save and open" }, { do: "key", keys: "ctrl+s" }]);
  expect(of('type "say \\"hi\\", then into the box"', "1. click [12]", "right-click at 300, 450", 'press "Save"', "press down arrow x5")).toEqual([{ do: "type", text: 'say "hi", then into the box' }, { do: "click", id: 12 }, { do: "click", x: 300, y: 450, button: "right" }, { do: "click", name: "Save" }, { do: "key", keys: "down", times: 5 }]);
  expect(of("open Paint.NET", 'fill "Email" with "a@b.c"', "hold w for 2 seconds", 'click "+1" 20 times', "scroll down 3", "look at the screen")).toEqual([{ do: "open", app: "Paint.NET" }, { do: "type", text: "a@b.c", clear: true, name: "Email" }, { do: "key", keys: "w", hold: 2000 }, { do: "click", name: "+1", count: 20 }, { do: "scroll", amount: -3 }]);
  await setup([[{ steps: ["open notepad", "click the first result"] }]], async (h, d, s) => {
    await s.enable();
    await h.agent.runTurn("go", h.ctxMgr);
    expect(lastTool(h)).toContain('Nothing was done: the step "click the first result" is not clear');
    expect(d.ops).not.toContain("open");
  });
});
