import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Agent } from "../src/agent";
import { ContextManager } from "../src/context";
import { WebUI, startGui } from "../src/gui";
import { InferenceClient } from "../src/inference/client";
import { createLogger } from "../src/log";
import { launchArgs } from "../src/models";
import { buildEnvMessage, systemMessage } from "../src/prompt";
import { Scheduler } from "../src/scheduler";
import { broken, looseEnds, owners, partText, type Plan, planFormat, readPlan, seatsFor, shown, work } from "../src/swarm";
import { withEngine } from "./helpers";

const plan: Plan = { agreement: "game.js calls drawCar(ctx, x, y) from car.js.", parts: [{ title: "Car", files: ["src/car.js"], task: "Draw the car." }, { title: "Road", files: ["src/road.js"], task: "Draw the road." }, { title: "Game", files: ["index.html", "src/game.js"], task: "The loop." }] };

test("as many agents as the context has room for, and only for a model that is on the card whole", () => {
  expect([32768, 65536, 98304, 262144, 16384].map((c) => seatsFor(c, true))).toEqual([2, 5, 8, 8, 1]);
  expect(seatsFor(262144, false)).toBe(0);
  expect([0, 64, 128, 300, 900].map((mb) => seatsFor(262144, true, mb * 1024 ** 2))).toEqual([8, 8, 5, 2, 1]); // a state of its own for each
  const m = { name: "small", file: "/m/small.gguf", bytes: 1 } as any, args = (seats?: number) => launchArgs("llama-server", m, 65536, [], seats).full.join(" ");
  expect(args()).toContain("-np 1 ");
  expect(args(5)).toContain("-np 5 --kv-unified ");
  expect(args(5)).toContain("-c 65536"); // shared, so it takes no more memory
});

test("a plan gives every file to one agent", () => {
  const read = (parts: object[], most = 8) => readPlan(JSON.stringify({ agreement: "a", parts }), most);
  const p = (title: string, ...files: string[]) => ({ title, files, task: "do it" });
  expect(read([p("A", "./src/a.js", "shared.js"), p("B", "src\\b.js", "Shared.js"), p("C", "SRC/A.js")])!.parts.map((x) => x.files)).toEqual([["src/a.js", "shared.js"], ["src/b.js"]]);
  expect(read([p("A", "a.js"), p("B", "b.js"), p("C", "c.js")], 2)!.parts).toHaveLength(2);
  expect(read([p("A", "a.js")])).toBeNull(); // one file is no swarm
  const halves = read([p("All", "game.js", "garage.js", "sound.js")], 2)!.parts; // what a 1.5B model wrote
  expect(halves.map((x) => x.files)).toEqual([["game.js", "sound.js"], ["garage.js"]]);
  expect(halves[1]!.task).toContain("garage.js. do it");
  for (const bad of ["", "no json", "{}", '{"parts":[{"files":"a"}]}']) expect(readPlan(bad, 4)).toBeNull();
});

test("thinking before the plan is kept short, and never longer than the user wants", () => {
  const budget = (limit?: number) => (planFormat(4, limit) as any).thinking_budget_tokens;
  expect([budget(), budget(160), budget(1000), budget(0)]).toEqual([500, 160, 500, undefined]);
});

test("agents keep to their files, and the first to write a new one has it", () => {
  const may = owners(plan);
  expect(may(0)("src/car.js")).toBeNull();
  expect(may(0)("src/Road.js")).toContain('part 2, "Road"');
  expect(may(1)("src/trees.js")).toBeNull();
  expect(may(2)("src/trees.js")).toContain("belongs to another agent");
});

test("all agents begin with the same words, so that the engine reads them once", () => {
  const texts = plan.parts.map((_, i) => partText("Make a car game", plan, i));
  let same = 0;
  while (texts.every((t) => t[same] === texts[0]![same])) same++;
  expect(texts[0]!.slice(0, same)).toContain("3. Game: index.html, src/game.js");
  expect(texts[1]).toContain('You do part 2, "Road", and nothing else: Draw the road.');
});

test("the app finds files that nothing loads, and pages that load what is not there", () => {
  const ends = (files: Record<string, string>, mine = Object.keys(files)) => looseEnds(mine, Object.keys(files), (f) => files[f]!, (f) => f in files || f === "img/car.png");
  const dory = { "index.html": '<div id="clock">00:00:00</div>', "clock.js": "setInterval(tick, 1000);" }; // what Dory 4B really wrote
  expect(ends(dory)).toEqual(["Nothing loads clock.js, so it has no effect."]);
  expect(ends({ ...dory, "index.html": '<script defer src="clock.js?v=2"></script>' })).toEqual([]);
  expect(ends({ "index.html": "<link rel=stylesheet href='css/a.css'><img src=img/car.png><script src=https://x.y/z.js></script><a href='no.html'>", "css/b.css": "" })).toEqual(["index.html loads css/a.css, which does not exist.", "Nothing loads css/b.css, so it has no effect."]);
  expect(ends({ "index.html": '<script type="module" src="./src/main.js"></script>', "src/main.js": 'import { car } from "./car";', "src/car.js": "export const car = 1;", "test/car.test.js": "", "server.js": "" })).toEqual([]);
  expect(ends(dory, ["index.html"])).toEqual([]); // not written by this swarm
  expect(ends({ "a.py": "", "b.js": "" })).toEqual([]); // no page
  // What Dory 4B built: each file fine, the page dead.
  const clock = 'export function clock(id = "clock") {\n  return setInterval(() => {\n    document.getElementById(id).textContent = new Date().toString();\n  }, 1000);\n}\n', dead = '<html><title>Clock</title><div id="clock"></div><script src="clock.js"></script></html>';
  expect(ends({ "index.html": dead, "clock.js": clock })).toEqual(['index.html loads clock.js as a plain script, but clock.js uses import or export, so the browser refuses it. It needs <script type="module">.', "Nothing calls what clock.js exports (clock), so it has no effect."]);
  expect(ends({ "index.html": dead.replace("<script src", '<script type="module" src'), "clock.js": clock })).toEqual(["Nothing calls what clock.js exports (clock), so it has no effect."]);
  expect(ends({ "index.html": dead.replace('<script src="clock.js">', '<script type="module">import { clock } from "./clock.js"; clock();'), "clock.js": clock })).toEqual([]);
  expect(ends({ "index.html": dead.replace("<script src", '<script type="module" src'), "clock.js": clock + "clock();\n" })).toEqual([]);
  expect(ends({ "index.html": '<script type=module src="main.js"></script>', "main.js": 'import { a } from "./a.js";\na();\n', "a.js": "export const a = () => 1;\nexport const unused = 2;\n" })).toEqual([]);
  const main = (line: string, lib: string) => ends({ "index.html": '<script type="module" src="js/main.js"></script>', "js/main.js": `${line}\nstart();\n`, "js/lib.js": lib });
  expect(ends({ "index.html": dead.replace('<script src="clock.js">', '<script type="module">import clock from "./clock.js"; clock();'), "clock.js": clock })).toEqual(['index.html imports a default (clock) from ./clock.js, which only exports clock, so the browser stops there. Write import { clock } from "./clock.js".']);
  expect(main('import { start, stop as halt } from "./lib.js";', "export function start() {}\n")).toEqual(["js/main.js imports stop from ./lib.js, which only exports start, so the browser stops there."]);
  expect(main('import { start } from "./lib";', "function start() {}\n")).toEqual(["js/main.js imports start from ./lib, which exports nothing, so the browser stops there."]);
  expect(main('import { start } from "./other.js";', "start();")).toContain("js/main.js imports ./other.js, which does not exist.");
  expect(ends({ "a.ts": 'import { b } from "./b.js";\nimport data from "./data.json";\nimport { no } from "./c";\nb; data; no;', "b.ts": "export const b = 1;", "data.json": "1", "c.ts": "export const c = 1;" })).toEqual(["a.ts imports no from ./c, which only exports c, so it fails as soon as it is loaded."]);
  for (const [line, lib] of [['import { start } from "./lib.js";', "function start() {}\nexport { start };"], ['import start from "./lib.js";', "export default () => {};"], ['import run, { start, type T } from "./lib";', "const a = 1;\nexport { a as start, a as default };\nexport type T = 1;"], ['import { start, b } from "./lib.js";', "export const start = () => {}, b = 2;"], ['import { start } from "./lib.js";', 'export * from "./x.js";'], ['import * as start from "./lib.js";', "export const a = 1;"], ['import { start } from "./lib.js";', 'const all = "src/**/*.ts";\nexport function start() {}\nconst more = "**/*";'], ['// import { gone } from "./lib.js";\nimport { start } from "./lib.js";', "export async function start() {}"], ['import { start } from "lib";\nimport "./lib.js";', "start();"]] as const)
    expect([line, main(line, lib).filter((e) => / imports /.test(e))]).toEqual([line, []]);
  expect(ends({ "index.html": '<script src="a.js"></script>', "a.js": "// export the data\nconst important = 1;\nexports = important;\nimportant.toFixed();\n" })).toEqual([]);
});

/** The page's server with room for three agents. */
function serve(h: any) {
  const ui = new WebUI(), log = createLogger(null, "x"), events: any[] = [];
  const make = (cfg: typeof h.cfg, to: any) => new Agent({ cfg, client: new InferenceClient(cfg, log, h.metrics), registry: h.registry, scheduler: new Scheduler(h.registry, h.locks, h.jobs, to, h.metrics, log, 4), jobs: h.jobs, locks: h.locks, metrics: h.metrics, repo: h.repo, log }, to);
  h.cfg.seats = { can: 3, on: 3 };
  h.cfg.maxContextTokens = 48 * 1024;
  const sizes: number[] = [];
  const hire = (cfg: typeof h.cfg, to: any) => { sizes.push(cfg.maxContextTokens); const ctx = new ContextManager(cfg, log); ctx.setSystem(systemMessage(cfg, false)); if (h.repo.current) ctx.setEnv(buildEnvMessage(cfg, h.repo.current)); return { agent: make(cfg, to), ctx }; };
  ui.subscribe((l) => events.push(JSON.parse(l)));
  const url = new URL(startGui(ui, { root: h.root, port: 0, cfg: h.cfg, ctx: h.ctxMgr, agent: make(h.cfg, ui), jobs: h.jobs, hire } as any)), headers = { "x-token": url.searchParams.get("t")! };
  const post = (p: string, body: object) => fetch(url.origin + p, { method: "POST", headers, body: JSON.stringify(body) });
  const until = async (what: () => unknown) => { for (let i = 0; i < 400; i++) { if (what()) return; await Bun.sleep(10); } throw new Error(`nothing came: ${JSON.stringify(events.slice(-6)).slice(0, 900)}`); };
  return { ui, events, sizes, url, headers, post, until };
}

const PAGE = "<script src=src/car.js></script><script src=src/road.js></script>\n";
test("over the real server: split up, built at the same time, put together", async () => {
  let together = 0, most = 0;
  await withEngine((body: any, st) => {
    const last = body.messages.at(-1), all = JSON.stringify(body.messages), part = Number(all.match(/You do part (\d)/)?.[1] ?? 0);
    if (body.response_format) return [{ content: JSON.stringify(plan) }, { finish: "stop" }];
    if (!part) return [{ content: "The car game is complete." }, { finish: "stop" }];
    if (part !== 3 && last.role === "user" && / is not\. Help |do(es)? not exist yet/.test(last.content)) return [{ content: last.content.includes("by checking") ? "Nothing was wrong." : "I cannot do that." }, { finish: "stop" }];
    if (last.role === "user") { together++; most = Math.max(most, together); }
    const call = (file: string) => ({ tool: { index: 0, id: `c${st.count}`, name: "edit_file", args: JSON.stringify({ path: file, content: part === 3 ? PAGE : `// part ${part}\n` }) } });
    if (last.role === "user") return [{ delayMs: 60 }, call(part === 1 ? "src/road.js" : plan.parts[part - 1]!.files[0]!), { finish: "tool_calls" }]; // the first one reaches for a file that is not its own
    together = Math.max(0, together - 1);
    return JSON.stringify(last).includes("belongs to another") ? [call("src/car.js"), { finish: "tool_calls" }] : part === 3 ? ({ status: 400, body: "broken" } as any) : [{ content: `Part ${part} is there.` }, { finish: "stop" }];
  }, undefined, async (h) => {
    const { ui, events, sizes, url, headers } = serve(h);
    const get = async () => (await (await fetch(url.origin + "/engines", { headers })).json()) as any;
    expect((await get()).swarm).toEqual({ can: 3, on: true });
    await fetch(url.origin + "/send", { method: "POST", headers, body: JSON.stringify({ text: "Make a car game" }) });
    for (let i = 0; i < 400 && !events.some((e) => e.type === "done"); i++) await Bun.sleep(10);

    const of = (t: string) => events.filter((e) => e.type === t), text = (f: string) => fs.readFileSync(path.join(h.root, f), "utf8");
    expect(most).toBe(3); // at the same time
    expect(sizes).toEqual([16384, 16384, 16384, 16384]); // a new agent takes over from the one that failed
    expect([text("src/car.js"), text("src/road.js"), text("index.html")]).toEqual(["// part 1\n", "// part 2\n", PAGE]); // nobody wrote over another
    expect(of("team")[0].parts.map((p: any) => p.title)).toEqual(["Car", "Road", "Game"]);
    expect(of("teamend")[0].states.map((s: any) => s.state)).toEqual(["done", "done", "failed"]);
    expect(of("teamend")[1].states[2]).toEqual({ state: "failed", text: "src/game.js was not written" }); // nor by the last step
    expect(of("teamnow").length).toBeGreaterThan(5);
    const end = h.mockState.bodies.at(-1)!.messages;
    expect(JSON.stringify(end)).toContain("Part 2 is there.");
    expect(JSON.stringify(end)).toContain("did not finish");
    expect(h.mockState.bodies.filter((b: any) => String(b.messages.at(-1).content).includes('Help with part 3, \\"Game\\", which was left unfinished'.replaceAll("\\", ""))).length).toBeOneOf([1, 2]); // those who were done tried; the second only if it was done in time
    expect(end.filter((m: any) => m.role === "user" && !m.content.startsWith("[tokencode note]"))).toHaveLength(2); // the agents' talk stays out of the chat
    expect(end.filter((m: any) => m.role === "user").at(-1).content).toContain("- src/game.js was planned, but does not exist."); // asked for once more
    // the plan begins like the chat does
    const ask = h.mockState.bodies[0]!;
    expect(ask.tool_choice).toBe("none");
    expect(ask.messages.slice(0, -1)).toEqual(end.slice(0, ask.messages.length - 1));
    expect(of("note").some((e) => /^3 agents wrote .* together\. 1 did not finish\./.test(e.text))).toBe(true);
    expect(of("saved")[0].text).toBe("Saved before the swarm began");
    h.cfg.seats = { can: 0, on: 1, why: "Too large." }; // the button stays, and says why
    expect((await get()).swarm).toEqual({ can: 0, on: false, why: "Too large." });
    const no = await fetch(url.origin + "/swarm", { method: "POST", headers, body: JSON.stringify({ on: true }) });
    expect([no.status, await no.text()]).toEqual([400, "Too large."]);
  });
});

const split = (body: any) => ({ last: body.messages.at(-1), part: Number(JSON.stringify(body.messages).match(/You do part (\d)/)?.[1] ?? 0) });
const write = (id: number, file: string, content: string) => [{ tool: { index: 0, id: `c${id}`, name: "edit_file", args: JSON.stringify({ path: file, content }) } }, { finish: "tool_calls" }];

test("what an agent left out is written in the last step, and its row says so", async () => {
  await withEngine((body: any, st) => {
    if (body.response_format) return [{ content: JSON.stringify(plan) }, { finish: "stop" }];
    const { last, part } = split(body);
    if (part === 3) return [{ content: "I would write a game." }, { finish: "stop" }];
    if (last.role === "tool") return part || JSON.stringify(body.messages).includes("x = 3") ? [{ content: "Done." }, { finish: "stop" }] : write(st.count, "src/game.js", "x = 3\n");
    return part ? write(st.count, plan.parts[part - 1]!.files[0]!, `x = ${part}\n`) : write(st.count, "index.html", PAGE);
  }, undefined, async (h) => {
    const { events, post, until } = serve(h), of = (t: string) => events.filter((e) => e.type === t);
    await post("/send", { text: "Make a car game" });
    await until(() => of("done").length);
    expect(of("teamend").map((e) => e.states[2])).toEqual([{ state: "failed", text: "index.html, src/game.js not written yet. The last step does it." }, { state: "done", text: "Finished in the last step" }]);
    expect(h.mockState.bodies.filter((b: any) => b.tool_choice?.function?.name === "edit_file").length).toBe(4); // the reminder, the new agent, and the two who were done and tried to help
  });
});

test("Stop ends all agents, and the model knows what was left unfinished", async () => {
  await withEngine((body: any) => {
    if (body.response_format) return [{ content: body.messages.at(-1).content.startsWith("go on") ? "{}" : JSON.stringify(plan) }, { finish: "stop" }];
    return split(body).part ? [{ content: "I am still" }, { hang: true }] : [{ content: "I will go on." }, { finish: "stop" }];
  }, undefined, async (h) => {
    const { events, post, until } = serve(h), of = (t: string) => events.filter((e) => e.type === t);
    await post("/send", { text: "Make a car game" });
    await until(() => h.mockState.count === 4 && of("teamnow").some((e) => e.text !== "Starting"));
    const pressed = Date.now();
    await post("/cancel", {});
    await until(() => of("done").length);
    expect(Date.now() - pressed).toBeLessThan(1500);
    expect(of("teamend")[0].states.map((s: any) => s.state)).toEqual(["failed", "failed", "failed"]);
    expect(h.mockState.count).toBe(4); // nobody puts anything together
    await post("/send", { text: "go on" });
    await until(() => of("done").length > 1);
    expect(of("note").some((e) => e.text.startsWith("One agent does this"))).toBe(true);
    const sent = JSON.stringify(h.mockState.bodies.at(-1)!.messages);
    expect(sent).toContain("Make a car game");
    expect(sent).toContain("src/road.js, index.html");
  });
});

test("in persistent mode every round is split up", async () => {
  await withEngine((body: any, st) => {
    if (body.response_format) return [{ content: JSON.stringify(plan) }, { finish: "stop" }];
    const { last, part } = split(body);
    return part && last.role === "user" ? write(st.count, plan.parts[part - 1]!.files[0]!, `// ${st.count}\n`) : [{ content: part ? "My part is there." : "The game got better in this round." }, { finish: "stop" }];
  }, undefined, async (h) => {
    const { events, post, until } = serve(h), of = (t: string) => events.filter((e) => e.type === t);
    await post("/send", { text: "Make a car game", persistent: true });
    await until(() => of("saved").length >= 2);
    await post("/cancel", {});
    await until(() => of("done").length);
    expect(of("team").length).toBeGreaterThanOrEqual(2);
    expect(of("saved").slice(0, 2).map((e) => e.text)).toEqual([1, 2].map((n) => `Round ${n} saved: The game got better in this round.`));
    const asked = h.mockState.bodies.filter((b: any) => b.response_format).map((b: any) => b.messages.at(-1).content);
    expect(asked[1]).toContain("choose up to 3 improvements");
  });
});

test("an agent that only talks has to write next, then someone new tries, and the rest goes to the last step", async () => {
  const asked: { i: number; text: string; must?: string; agent: number }[] = [], states: string[][] = [[], [], []], there = new Map<string, string>(); let agents = 0;
  const plan: Plan = { agreement: "a", parts: [{ title: "car", files: ["src/car.js", "src/wheel.js"], task: "the car" }, { title: "road", files: ["src/road.js"], task: "the road" }, { title: "sky", files: ["sky.js", "sky.css"], task: "the sky" }] };
  const code = Array.from({ length: 6 }, (_, i) => `const sky${i} = ${i};`).join("\n");
  const r = await work({
    cfg: { maxContextTokens: 24576, maxTokens: 4000 } as any, goal: "Make a car game", plan, signal: new AbortController().signal, approve: async () => true,
    exists: (f) => there.has(f), save: (f, text) => void there.set(f, text), onState: (i, state, text) => void states[i]!.push(`${state} ${text}`),
    hire: () => { const agent = ++agents; let i = -1, helping = false; return { ctx: {} as any, agent: { cancel() {}, runTurn: async (text: string, _: unknown, o: any) => {
      if (i < 0) i = +text.match(/You do part (\d)/)![1]! - 1;
      if ((helping ||= text.startsWith("Your part is done"))) return { finalText: "I cannot do that.", cancelled: false } as any;
      asked.push({ i, text, must: o.must, agent });
      if (i === 1 && o.must) there.set("src/road.js", "x"); // it writes as soon as it has to
      const said = i === 0 ? "I would make a car." : i === 1 ? "I wrote `road.js`. It has curves and hills." : o.must ? "- Both files are there now." : `Here is the sky.\n\n**sky.js**\n\`\`\`js\n${code}\n\`\`\``;
      if (i === 2 && o.must) there.set("sky.css", "y");
      return { finalText: said, cancelled: false, truncated: false, steps: 1, toolOps: 0, wallMs: 1, userText: text } as any;
    } } }; },
  });
  const of = (i: number) => asked.filter((a) => a.i === i);
  expect(of(0).map((a) => a.must)).toEqual([undefined, "edit_file", "edit_file"]);
  expect(of(0)[1]!.text).toContain("None of your files exist yet");
  expect(of(0)[2]!.agent).not.toBe(of(0)[0]!.agent);
  expect(of(0)[2]!.text).toEndWith("write the complete src/car.js with the edit_file tool.");
  expect(of(1).length).toBe(2);
  expect(there.get("sky.js")).toBe(`${code}\n`); // it was only in the reply
  expect(of(2)[1]!.text).toStartWith("sky.css does not exist yet");
  expect(r.failed).toBe(1);
  expect(r.reports[0]).toContain("src/car.js, src/wheel.js are missing and nobody else writes them, so do that first. The task was: the car");
  expect(states.map((s) => s.at(-1))).toEqual(["failed src/car.js, src/wheel.js not written yet. The last step does it.", "done I wrote road.js.", "done Both files are there now."]);
});

test("a file counts when the model only wrote the call for it, also of a tool it made up", () => {
  const call = (path: string, name = "write_file", more = {}) => JSON.stringify({ name, arguments: { path, content: `// ${path.replace("./", "")}\n`, ...more } }, null, 2), fence = (t: string) => `\`\`\`json\n${t}\n\`\`\``;
  const page: [string, string][] = [["index.html", "// index.html\n"]];
  for (const t of [call("index.html"), fence(call("index.html")), `Here it is:\n\n${fence(call("./index.html", "create_file"))}\n\nIt loads all scripts.`]) expect([t, shown(t, ["index.html", "b.js"])]).toEqual([t, page]);
  expect(shown(`${fence(call("a.js"))}\n\n${fence(call("b.js", "edit_file"))}`, ["a.js", "b.js"]).map(([f]) => f)).toEqual(["a.js", "b.js"]);
  // the real Qwen2.5 Coder 1.5B, asked for four files
  const line = (path: string, text: string) => JSON.stringify({ name: "edit_file", arguments: { path, old_string: "", new_string: text } }), four = `<tools>\n${line("src/clock.js", "if (a) { b('}'); }")}\n${line("src/style.css", "a { b: c }")}\n${line("index.html", "<p>")}\n{"name": "edit_file", "arguments": {"path": "da`;
  expect(shown(four, ["clock.js", "date.js", "style.css"])).toEqual([["clock.js", "if (a) { b('}'); }"], ["style.css", "a { b: c }"]]);
  for (const t of [call("other.js"), call("../index.html"), call("index.html", "write_file", { append: true }), call("index.html").slice(0, -4), JSON.stringify({ name: "index.html", version: "1" })]) expect([t, shown(t, ["index.html"])]).toEqual([t, []]);
});

test("code in a reply is only saved where it clearly belongs", () => {
  for (const t of ["```js\n// greeting.js\na\nb\nc\nd\n```", "**greeting.js**\n```js\na\nb\nc\nd\ne\n```"]) expect([t, shown(t, ["date.js"])]).toEqual([t, []]);
  expect(shown("```js\nimport { a } from './greeting.js';\na\nb\nc\nd\n```", ["date.js"])).toHaveLength(1);
  const code = "a\nb\nc\nd\ne", block = (lang: string, text = code) => `\`\`\`${lang}\n${text}\n\`\`\``;
  expect(shown(`Here it is:\n${block("js")}`, ["a.js"])).toEqual([["a.js", `${code}\n`]]);
  expect(shown(`a.js:\n${block("js")}\n\nb.js:\n${block("javascript")}`, ["a.js", "b.js"]).map(([f]) => f)).toEqual(["a.js", "b.js"]);
  for (const [text, files] of [[`${block("js")}\n${block("js")}`, ["a.js"]], [block("js"), ["a.js", "b.js"]], [block("css"), ["a.js"]], [block("js", "a\nb"), ["a.js"]], [block("js", `${code}\n// ... rest of the code`), ["a.js"]], ["no code", ["a.js"]]] as [string, string[]][]) expect([text, shown(text, files)]).toEqual([text, []]);
  expect(readPlan(JSON.stringify({ agreement: "", parts: [{ title: "a", files: ["a.js", "a.js.map"], task: "x" }, { title: "b", files: ["b.js.map"], task: "x" }, { title: "c", files: ["c.js"], task: "x" }] }), 4)?.parts.map((p) => p.files)).toEqual([["a.js"], ["c.js"]]);
});

test("parts that are not connected are named, and looked at once more", async () => {
  const two: Plan = { agreement: "a", parts: [{ title: "Page", files: ["index.html"], task: "x" }, { title: "Clock", files: ["clock.js"], task: "y" }] };
  await withEngine((body: any, st) => {
    if (body.response_format) return [{ content: JSON.stringify(two) }, { finish: "stop" }];
    const { last, part } = split(body);
    if (part) return last.role === "user" ? write(st.count, two.parts[part - 1]!.files[0]!, part === 1 ? "<div id=clock></div>\n" : "tick();\n") : [{ content: "My part is there." }, { finish: "stop" }];
    if (last.role === "user" && last.content.startsWith("This does not fit")) return [{ tool: { index: 0, id: `c${st.count}`, name: "edit_file", args: JSON.stringify({ path: "index.html", old_string: "</div>", new_string: "</div><script src=clock.js></script>" }) } }, { finish: "tool_calls" }];
    return [{ content: "The clock is complete." }, { finish: "stop" }]; // it is not
  }, undefined, async (h) => {
    const { events, post, until } = serve(h), of = (t: string) => events.filter((e) => e.type === t);
    await post("/send", { text: "Make a clock" });
    await until(() => of("done").length);
    const asked = h.mockState.bodies.filter((b: any) => !/You do part/.test(JSON.stringify(b.messages)) && !b.response_format && b.messages.at(-1).role === "user").map((b: any) => b.messages.at(-1).content);
    expect(asked).toHaveLength(2);
    expect(fs.readFileSync(path.join(h.root, "index.html"), "utf8")).toContain("<script src=clock.js>");
    expect(asked[0]).toContain("Found already:\n- Nothing loads clock.js, so it has no effect.");
    expect(asked[1]).toStartWith("This does not fit together yet:\n- Nothing loads clock.js");
    expect(of("note").some((e) => e.text.startsWith("Not right yet: Nothing loads clock.js"))).toBe(true);
  });
});

/** Made-up agents: `act` is what agent `i` does with a message. */
function crew(plan: Plan, act: (i: number, text: string, o: { mayWrite: (f: string) => string | null; news: () => string | null; stopped: Promise<void> }) => Promise<string>, more: object = {}) {
  const files = new Map<string, string>(), said: string[] = [], rows: string[][] = plan.parts.map(() => []), stop = new AbortController();
  const put = (o: { mayWrite: (f: string) => string | null }, f: string, text = `${f}();`) => { const no = o.mayWrite(f); if (!no) files.set(f, text); return no; };
  const run = () => work({
    cfg: { maxContextTokens: 24576, maxTokens: 4000 } as any, goal: "g", plan, signal: stop.signal, approve: async () => true, exists: (f) => files.has(f), read: (f) => files.get(f) ?? "", save: (f, text) => void files.set(f, text),
    onState: (i, state, text) => void rows[i]!.push(`${state} ${text}`),
    hire: (_, ui) => { let i = -1, halt = () => {}; return { ctx: {} as any, agent: { cancel: () => halt(), runTurn: async (text: string, _c: unknown, o: any) => {
      if (i < 0) i = +text.match(/You do part (\d)/)![1]! - 1;
      said.push(`${i + 1}: ${text}`);
      let cancelled = false;
      const stopped = new Promise<void>((done) => (halt = () => { cancelled = true; done(); }));
      const finalText = await act(i, text, { ...o, stopped, on: ui.now });
      return { finalText, cancelled, truncated: false } as any;
    } } }; }, ...more,
  });
  return { files, said, rows, put, run, stop };
}
const part = (title: string, ...files: string[]) => ({ title, files, task: `the ${title}` });

test("whoever is done writes files that a slower agent has not begun", async () => {
  const told: (string | null)[] = [], refused: (string | null)[] = [];
  const c = crew({ agreement: "a", parts: [part("car", "car.js"), part("game", "a.js", "b.js", "c.js", "d.js")] }, async (i, text, o) => {
    if (text.includes("by checking")) return "Nothing was wrong."; // the slower one is done before its helper
    if (text.startsWith("Your part")) { for (const f of ["c.js", "d.js"]) expect(c.put(o, f, "by car")).toBe(null); expect(o.mayWrite("b.js")).toContain("belongs to another agent"); await Bun.sleep(40); return "Both are there."; }
    if (i === 0) { c.put(o, "car.js"); return "The car drives."; }
    await Bun.sleep(20);
    c.put(o, "a.js");
    told.push(o.news(), o.news());
    c.put(o, "b.js");
    refused.push(c.put(o, "d.js"));
    return "The game runs.";
  });
  const r = await c.run();
  expect(c.said[2]).toStartWith('1: Your part is done, but the whole is not. Help with part 2, "game", whose agent is still working. Its task: the game\nWrite c.js, d.js for it now');
  expect(c.said[2]).toContain("a.js, b.js are its own agent's work, so leave them alone");
  expect(told).toEqual(["Another agent was done early and now writes c.js, d.js for you. Leave them out and go on with the rest.", null]);
  expect(refused[0]).toContain("has taken over d.js from you");
  expect([c.files.get("b.js"), c.files.get("c.js"), c.files.get("d.js")]).toEqual(["b.js();", "by car", "by car"]);
  expect(c.said.some((x) => x.includes("not exist yet"))).toBe(false); // nobody asks the slower one for files that it gave away
  expect([r.failed, r.lent]).toEqual([0, 2]);
  expect(r.reports[1]).toBe("The game runs. The agent of part 1 wrote c.js, d.js: Both are there.");
  expect(c.rows.map((x) => x.at(-1))).toEqual(["done The car drives. Then helped with game.", "done The game runs. Then helped with car."]);
});

test("a file belongs to the first who writes it, and comes back when the helper does not write it", async () => {
  for (const quick of [true, false]) {
    let no: string | null = "", news = "";
    const c = crew({ agreement: "a", parts: [part("car", "car.js"), part("game", "a.js", "b.js")] }, async (i, text, o) => {
      if (/^Your part|^None of/.test(text)) { await Bun.sleep(quick ? 30 : 5); if (quick && text.includes("Help with part")) no = c.put(o, "b.js", "late"); return "Well."; }
      if (i === 0) { c.put(o, "car.js"); return "The car drives."; }
      await Bun.sleep(quick ? 10 : 40); // the helper has b.js by now
      c.put(o, "a.js"); news = o.news() ?? "";
      if (quick || news.includes("yours again")) c.put(o, "b.js", "own");
      return "The game runs.";
    });
    const r = await c.run();
    expect([quick, c.files.get("b.js"), r.failed, r.lent]).toEqual([quick, "own", 0, 0]);
    if (quick) expect(no).toContain("belongs to another agent"); else expect(news).toContain("b.js was not written by the other agent after all, so it is yours again.");
  }
});

test("what an agent leaves behind is written by another one", async () => {
  const c = crew({ agreement: "a", parts: [part("car", "car.js"), part("road", "road.js", "sky.js")] }, async (i, text, o) => {
    if (i === 1) { await Bun.sleep(10); throw new Error("the engine is gone"); }
    for (const f of text.startsWith("Your part") ? text.match(/Write (.*?) for it/)![1]!.split(", ") : ["car.js"]) c.put(o, f);
    return "There it is.";
  });
  const r = await c.run();
  expect([...c.files.keys()].sort()).toEqual(["car.js", "road.js", "sky.js"]);
  expect(r.failed).toBe(0);
  expect(r.reports[1]).toStartWith("did not finish (the engine is gone). The agent of part 1 wrote ");
  expect(c.rows[1]!.at(-1)).toBe("done Finished by another agent");
});

test("finished parts are checked while others still write, and a check cannot break them", async () => {
  const good = "function road() {\n  return 1;\n}\n".repeat(3);
  for (const change of ["function road( {", "", `${good}road();\n`]) {
    const c = crew({ agreement: "a", parts: [part("car", "car.js"), part("road", "road.js"), part("game", "game.js")] }, async (i, text, o) => {
      if (text.includes('checking part 2, "road"')) { expect(o.mayWrite("road.js")).toBe(null); expect(o.mayWrite("game.js")).toContain("belongs"); c.files.set("road.js", change); return "I fixed the road."; }
      if (text.startsWith("Your part")) return "Nothing was wrong.";
      if (i === 2) await Bun.sleep(40);
      c.put(o, `${["car", "road", "game"][i]}.js`, good);
      return "Done.";
    });
    const r = await c.run(), fine = change.length > good.length;
    expect(c.files.get("road.js")).toBe(fine ? change : good);
    expect([r.checked, r.failed]).toEqual([2, 0]); // each once, and not the last one
    expect(r.reports[1]).toBe(fine ? "Done. The agent of part 1 checked it and changed road.js: I fixed the road." : "Done. The agent of part 1 checked it: its changes did more harm than good and were undone.");
  }
});

test("a check does not hold up the end, and Stop ends helpers too", async () => {
  for (const stop of [false, true]) {
    const c = crew({ agreement: "a", parts: [part("car", "car.js"), part("road", "road.js"), part("game", "game.js")] }, async (i, text, o) => {
      if (text.startsWith("Your part")) { if (stop) setTimeout(() => c.stop.abort(), 5); await o.stopped; return ""; }
      if (i === 2) await (stop ? o.stopped : Bun.sleep(20)); else c.put(o, `${["car", "road"][i]}.js`);
      if (i === 2 && !stop) c.put(o, "game.js");
      return "Done.";
    }, { grace: 30 });
    const t0 = performance.now(), r = await c.run();
    expect(performance.now() - t0).toBeLessThan(400);
    expect([r.failed, r.checked]).toEqual([stop ? 1 : 0, 0]);
    expect(c.rows[2]!.at(-1)).toBe(stop ? "failed Stopped" : "done Done.");
  }
});

test("the app itself finds files with syntax errors", () => {
  const bad = (f: string, text: string) => broken([f], () => text);
  expect(bad("a.js", "const a = 1;\nlet b = {\n")[0]).toMatch(/^a\.js has a syntax error in line \d: .+\.$/);
  expect(bad("src/a.ts", "const a: = 1;")).toHaveLength(1);
  expect(bad("data.json", '{ "a": 1, }')).toHaveLength(1);
  for (const [f, text] of [["a.js", "const a = <b>x</b>;"], ["a.js", "if (x) return;\nmodule.exports = 1;"], ["a.ts", "const a = <T,>(x: T): T => x;"], ["a.tsx", "const a = <b>x</b> as any;"], ["a.js", ""], ["tsconfig.json", "{ // a comment\n}"], ["a.py", "def ("], ["a.mjs", "await x();\nexport default 1;"], ["a.js", "#!/usr/bin/env node\nwith (a) b();"]] as const) expect([f, text, bad(f, text)]).toEqual([f, text, []]);
});

test("an agent that fails is replaced by a new one, which goes on from there", async () => {
  let fails = 0;
  const c = crew({ agreement: "a", parts: [part("car", "car.js"), part("road", "road.js", "sky.js")] }, async (i, text, o) => {
    if (i === 0) { await (text.startsWith("Your part") ? o.stopped : Bun.sleep(30)); c.put(o, "car.js"); return "The car drives."; }
    if (!fails++) { c.put(o, "road.js"); throw new Error("the engine is gone"); }
    c.put(o, "sky.js");
    return "The road is there.";
  }, { grace: 10 });
  const r = await c.run();
  expect(fails).toBe(2);
  expect(c.said[2]).toEndWith("Another agent began this part and stopped early. road.js exists already. Begin now: write the complete sky.js with the edit_file tool.");
  expect([r.failed, r.reports[1]]).toEqual([0, "The road is there."]);
  expect(c.rows[1]).toContain("working Trying again");
});

test("a plan that cannot be read is asked for again, once", async () => {
  let plans = 0;
  await withEngine((body: any, st) => {
    if (body.response_format) return [{ content: ++plans === 1 ? '{"agreement": "a", "parts": [{"ti' : JSON.stringify(plan) }, { finish: "stop" }];
    const { last, part } = split(body);
    return part && last.role === "user" && last.content.includes("You do part") ? write(st.count, plan.parts[part - 1]!.files[0]!, `x = ${part}\n`) : [{ content: "Done." }, { finish: "stop" }];
  }, undefined, async (h) => {
    const { events, post, until } = serve(h), of = (t: string) => events.filter((e) => e.type === t);
    await post("/send", { text: "Make a car game" });
    await until(() => of("done").length);
    expect([plans, of("team").length]).toEqual([2, 1]);
  });
});

test("over the real server: at extra high a second chat looks at the work, and the first one fixes what it found", async () => {
  const car = "export const car = 1;\nexport const wheels = () => car * 4;\nexport const doors = () => car * 5;\n", kinds: string[] = [], write = (id: string, content: string) => [{ tool: { index: 0, id, name: "edit_file", args: JSON.stringify({ path: "src/car.ts", content }) } }, { finish: "tool_calls" }], say = (content: string) => [{ content }, { finish: "stop" }];
  let main = 0, other = 0, fixed = false;
  await withEngine((body: any) => {
    const fresh = JSON.stringify(body.messages).includes("with fresh eyes. Somebody else did it");
    kinds.push(fresh ? (body.response_format ? "list" : "look") : "work");
    if (body.response_format) return say(JSON.stringify({ findings: [{ file: "src/car.ts", line: "export const doors = () => car * 5;", problem: "A car has four doors, and this gives five.", kind: "wrong", seen: false }] }));
    if (fresh) return ++other === 1 ? write("x", "export const broken = 1;\n") : say("The doors are wrong.");
    if (body.messages.at(-1).content.includes("has not seen this chat")) { fixed = true; return write("b", car.replace("5", "4")); }
    return ++main === 1 ? write("a", car) : say(fixed ? "A car with four doors." : "Done.");
  }, { verify: "" }, async (h) => {
    fs.rmSync(path.join(h.root, "package.json"), { force: true }); // no check of its own to ask for
    const s = serve(h);
    Object.assign(h.cfg, { thinks: { off: true, efforts: ["low", "medium", "high", "xhigh"] }, thinking: "extra high", seats: { can: 1, on: 1 } });
    expect((await s.post("/send", { text: "add a car with four doors" })).status).toBe(200);
    await s.until(() => s.events.some((e) => JSON.stringify(e).includes("A car with four doors.")));
    expect(kinds.join(" ")).toMatch(/^(work ){2,3}look look list work work$/);
    expect(fs.readFileSync(path.join(h.root, "src/car.ts"), "utf8")).toBe(car.replace("5", "4"));
    const told = JSON.stringify(s.events);
    expect(told).toContain("with fresh eyes");
    expect(told).toContain("this gives five");
    expect(told).not.toContain("The doors are wrong."); // what the second chat says stays there
    expect(JSON.stringify(h.ctxMgr.messages())).not.toContain("Somebody else did it");
  });
});
