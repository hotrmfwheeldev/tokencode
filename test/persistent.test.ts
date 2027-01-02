import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Agent } from "../src/agent";
import { WebUI, startGui } from "../src/gui";
import { InferenceClient } from "../src/inference/client";
import { createLogger } from "../src/log";
import { Scheduler } from "../src/scheduler";
import { withEngine } from "./helpers";
import { AREAS, gist, persist, roundText, type Round, type Work } from "../src/persistent";
import { changed, Versions, type Version } from "../src/versions";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode-versions-")), before = process.env.TOKENCODE_HOME;
beforeAll(() => { process.env.TOKENCODE_HOME = home; });
afterAll(() => { if (before === undefined) delete process.env.TOKENCODE_HOME; else process.env.TOKENCODE_HOME = before; fs.rmSync(home, { recursive: true, force: true }); });

const project = () => {
  const root = fs.mkdtempSync(path.join(home, "p-")), put = (name: string, text: string) => { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), text); };
  const names = () => [...new Bun.Glob("**/*").scanSync({ cwd: root })].map((f) => f.replaceAll("\\", "/")).sort();
  return { root, put, names, read: (name: string) => fs.readFileSync(path.join(root, name), "utf8"), versions: new Versions(root) };
};

test("a project goes back to a saved version, and forward again", () => {
  const p = project();
  p.put("game.html", "one"); p.put("src/a.js", "a"); p.put("src/same.js", "same");
  const first = p.versions.save(p.names(), "Before")!;
  expect(p.versions.save(p.names(), "again")).toBeNull(); // nothing changed
  p.put("game.html", "two"); p.put("src/new/b.js", "b"); fs.rmSync(path.join(p.root, "src/a.js"));
  const second = p.versions.save(p.names(), "Round 1")!;
  expect(changed(first.files, second.files).sort()).toEqual(["game.html", "src/a.js", "src/new/b.js"]);
  p.put("game.html", "three, not saved yet");
  const r = p.versions.restore(first.id, p.names());
  expect(r).toMatchObject({ written: expect.arrayContaining(["game.html", "src/a.js"]), removed: ["src/new/b.js"], failed: [] });
  expect([p.read("game.html"), p.read("src/a.js"), p.names().length]).toEqual(["one", "a", 3]);
  p.versions.restore(r.before!.id, p.names());
  expect([p.read("game.html"), p.names().includes("src/new/b.js"), p.names().includes("src/a.js")]).toEqual(["three, not saved yet", true, false]);
  expect(() => p.versions.restore("nope", p.names())).toThrow("no longer there");
});

test("old versions make room, but the first one stays", () => {
  const p = project();
  for (let i = 0; i < 60; i++) { p.put("a.txt", `text ${i}`); p.versions.save(p.names(), `Round ${i}`); }
  const list = p.versions.list();
  expect([list.length, list[0]!.text, list.at(-1)!.text]).toEqual([41, "Round 0", "Round 59"]);
  const dir = path.join(home, "versions");
  const blobs = fs.readdirSync(dir).map((d) => path.join(dir, d, "files")).find((d) => fs.readdirSync(d).length > 20)!;
  expect(fs.readdirSync(blobs)).toHaveLength(41);
  p.versions.restore(list[0]!.id, p.names());
  expect(p.read("a.txt")).toBe("text 0");
});

test("the last words of a round become one line", () => {
  expect(gist("**Done.** The car now has a horn, press H. Try it!\n\n- more")).toBe("Done. The car now has a horn, press H.");
  expect(gist("Summary:\n\n```js\ncode();\n```\n- Added a garage with three cars")).toBe("Added a garage with three cars");
  expect(gist("")).toBe("");
  expect(gist("word ".repeat(90)).length).toBeLessThan(181);
});

/** Plays rounds with made-up results. Stops after the last one. */
async function play(results: ({ say?: string; error?: string; fails?: boolean; same?: boolean; cut?: boolean } | undefined)[], more: Partial<Work> = {}) {
  const stop = new AbortController(), texts: string[] = [], rounds: Round[] = [], saved: string[] = [], back: string[] = [], waits: number[] = [], notes: string[] = [];
  let at = -1, id = 0;
  const n = await persist({
    goal: "Make a car game", signal: stop.signal,
    turn: async (text) => { texts.push(text); at++; const r = results[at]; if (!r) { stop.abort(); return { cancelled: true } as any; } return { finalText: r.say ?? "", error: r.error, truncated: !!r.cut, toolOps: 1, cancelled: false } as any; },
    check: async () => ({ ok: !results[at]?.fails, output: "TypeError: horn is not a function" }),
    save: async (text, ok) => (results[at]?.same ? null : ((saved.push(text), { id: String(id++), text, ok, at: 0, files: {} }) as Version)),
    back: async (v) => { back.push(v.text); }, wishes: () => [], revive: async () => {},
    onRound: (r) => rounds.push({ ...r }), onSaved: () => {}, note: (t) => notes.push(t), sleep: async (ms) => { waits.push(ms); }, ...more,
  });
  return { n, texts, rounds, saved, back, waits, notes };
}

test("rounds go on with different things until the user stops them", async () => {
  const r = await play([{ say: "The game runs and has one car." }, { say: "Added a horn for the car." }, { same: true }, { say: "Nicer colours for the road." }]);
  expect(r.n).toBe(4); // the fifth was not finished
  expect(r.texts[0]).toStartWith("Make a car game\n\n(");
  expect(r.rounds.map((x) => x.area)).toEqual(["the first version", AREAS[0]!.name, AREAS[1]!.name, AREAS[2]!.name, AREAS[3]!.name]);
  expect(r.texts[2]).toContain("1. The game runs and has one car.\n2. Added a horn for the car.");
  expect(r.texts[3]).toContain("The last round changed nothing");
  expect(r.saved).toEqual(["Before persistent mode", "Round 1: The game runs and has one car.", "Round 2: Added a horn for the car.", "Round 4: Nicer colours for the road."]);
  for (const t of r.texts.slice(1)) expect(t).toContain("Make a car game");
});

test("a failing check is repaired first, and given up after three rounds", async () => {
  const fixed = await play([{ say: "The first version is there." }, { say: "Added a horn for the car.", fails: true }, { say: "The horn works again now." }]);
  expect(fixed.rounds.map((x) => x.area)[2]).toBe("repairing");
  expect(fixed.texts[2]).toContain("horn is not a function");
  expect(fixed.back).toEqual([]);
  const lost = await play([{ say: "The first version is there." }, { fails: true }, { fails: true }, { fails: true }, { say: "Something else is better." }]);
  expect(lost.back).toEqual(["Round 1: The first version is there."]);
  expect(lost.rounds[4]!.area).not.toBe("repairing");
  expect(lost.texts[4]).toContain("Tried and taken back");
});

test("an engine that does not answer is waited for, and not for ever", async () => {
  let revived = 0;
  const r = await play([{ say: "The first version is there." }, { error: "refused" }, { error: "refused" }, { say: "It is quicker than before." }], { revive: async () => { revived++; } });
  expect(r.waits).toEqual([10_000, 20_000]);
  expect(revived).toBe(2);
  expect(r.rounds.at(-1)!.n).toBe(5);
  const dead = await play(Array(20).fill({ error: "refused" }));
  expect(dead.notes.at(-1)).toContain("did not answer");
  expect(dead.texts).toHaveLength(7);
});

test("what the user writes meanwhile comes first", async () => {
  const wishes = [[], ["Make the car red"], []] as string[][];
  const r = await play([{ say: "The first version is there." }, { say: "The car is red from now on." }], { wishes: () => wishes.shift() ?? [] });
  expect(r.texts[1]).toContain('"""Make the car red"""');
  expect(r.rounds.map((x) => x.area)).toEqual(["the first version", "what you wrote", AREAS[0]!.name]);
  expect(roundText({ n: 30, goal: "g", done: Array.from({ length: 29 }, (_, i) => `thing ${i + 1}`), area: "x" })).toContain("10. thing 10\n"); // only the latest 20
});

test("over the real server: rounds, a wish, a question, stop, and back", async () => {
  await withEngine((body: any, st) => {
    const last = body.messages.at(-1), round = Number(JSON.stringify(body.messages).match(/.*Round (\d+)\. You work/s)?.[1] ?? 1);
    // flagged because it deletes a folder, and harmless because there is none
    if (last.role === "user" && round === 2) return [{ tool: { index: 0, id: `r${st.count}`, name: "run_shell", args: JSON.stringify({ command: "rm -r no-such-folder" }) } }, { finish: "tool_calls" }];
    if (last.role === "user" || JSON.stringify(last).includes("did not approve")) return [{ tool: { index: 0, id: `e${st.count}`, name: "edit_file", args: JSON.stringify({ path: `src/part${round}.ts`, content: `export const part = ${round};\n` }) } }, { finish: "tool_calls" }];
    return [{ content: `Part ${round} of the game was added.` }, { finish: "stop" }];
  }, undefined, async (h) => {
    const ui = new WebUI(), log = createLogger(null, "x"), client = new InferenceClient(h.cfg, log, h.metrics);
    const agent = new Agent({ cfg: h.cfg, client, registry: h.registry, scheduler: new Scheduler(h.registry, h.locks, h.jobs, ui, h.metrics, log, 4), jobs: h.jobs, locks: h.locks, metrics: h.metrics, repo: h.repo, log }, ui);
    const events: any[] = [];
    ui.subscribe((l) => events.push(JSON.parse(l)));
    const url = new URL(startGui(ui, { root: h.root, port: 0, cfg: h.cfg, ctx: h.ctxMgr, agent, jobs: h.jobs } as any)), headers = { "x-token": url.searchParams.get("t")! };
    const post = (p: string, body: object) => fetch(url.origin + p, { method: "POST", headers, body: JSON.stringify(body) });
    const until = async (what: () => unknown) => { for (let i = 0; i < 300; i++) { if (what()) return; await Bun.sleep(10); } throw new Error(`nothing came: ${JSON.stringify(events.slice(-6)).slice(0, 900)}`); };
    const of = (type: string) => events.filter((e) => e.type === type), exists = (n: number) => fs.existsSync(path.join(h.root, `src/part${n}.ts`));

    expect((await post("/send", { text: "Make a car game", persistent: true })).status).toBe(200);
    await until(() => of("approval").length);
    expect((await post("/version", { id: of("saved")[0].id })).status).toBe(409); // not while it works
    expect((await post("/send", { text: "Make the car red" })).status).toBe(200);
    await post("/approve", { id: of("approval")[0].id, ok: false });
    await until(() => of("saved").length >= 4);
    await post("/cancel", {});
    await until(() => of("done").length);
    expect(of("round").slice(0, 3).map((e) => e.text)).toEqual(["Round 1: the first version", `Round 2: ${AREAS[0]!.name}`, "Round 3: what you wrote"]);
    expect(of("saved")[0].text).toBe("Round 1 saved: Part 1 of the game was added.");
    expect(JSON.stringify(h.mockState.bodies.at(-1).messages)).toContain("Make the car red");
    expect(of("persistent").map((e) => e.on)).toEqual([true, false]);
    expect(ui.transcript().some((l) => l.includes('"type":"persistent"'))).toBe(false); // an old chat must not look as if it still ran
    // what was sent before is never changed, so the engine reads only what is new
    const sent = h.mockState.bodies.map((b: any) => b.messages.map((m: any) => JSON.stringify(m)).join("\n"));
    for (let i = 1; i < sent.length; i++) expect(sent[i]!.startsWith(sent[i - 1]!)).toBe(true);

    expect([exists(1), exists(2), exists(3)]).toEqual([true, true, true]);
    expect((await post("/version", { id: of("saved")[0].id })).status).toBe(200);
    expect([exists(1), exists(2), exists(3)]).toEqual([true, false, false]);
    expect((await post("/version", { id: "gone" })).status).toBe(404);
  });
});

test("without an answer a question waits once, and the next ones only briefly", async () => {
  await withEngine((body: any, st) => {
    const last = body.messages.at(-1), asks = body.messages.filter((m: any) => m.role === "tool").length;
    return last.role === "user" || asks < 4 ? [{ tool: { index: 0, id: `r${st.count}`, name: "run_shell", args: JSON.stringify({ command: `rm -r no-such-folder-${st.count}` }) } }, { finish: "tool_calls" }] : [{ content: "I left the folder alone." }, { finish: "stop" }];
  }, undefined, async (h) => {
    const ui = new WebUI(), log = createLogger(null, "x"), at: number[] = [], waits: number[] = [];
    const agent = new Agent({ cfg: h.cfg, client: new InferenceClient(h.cfg, log, h.metrics), registry: h.registry, scheduler: new Scheduler(h.registry, h.locks, h.jobs, ui, h.metrics, log, 4), jobs: h.jobs, locks: h.locks, metrics: h.metrics, repo: h.repo, log }, ui);
    const url = new URL(startGui(ui, { root: h.root, port: 0, cfg: h.cfg, ctx: h.ctxMgr, agent, jobs: h.jobs, patience: 600 } as any)), headers = { "x-token": url.searchParams.get("t")! };
    const post = (p: string, body: object) => fetch(url.origin + p, { method: "POST", headers, body: JSON.stringify(body) });
    ui.subscribe((l) => {
      const e = JSON.parse(l);
      if (e.type === "approval") { at.push(Date.now()); if (at.length === 3) void post("/approve", { id: e.id, ok: false }); } // the user is back
      if (e.type === "answered") waits.push(Date.now() - at.at(-1)!);
    });
    await post("/send", { text: "Make a car game", persistent: true });
    for (let i = 0; i < 400 && waits.length < 4; i++) await Bun.sleep(10);
    await post("/cancel", {});
    expect(waits[0]).toBeGreaterThan(550);
    expect(waits[1]).toBeLessThan(400);
    expect(waits[3]).toBeGreaterThan(550); // patient again
  });
});
