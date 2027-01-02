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
import { looseEnds, owners, partText, planFormat, readPlan, seatsFor, shown, work, type Plan } from "../src/swarm";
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
  for (const [line, lib] of [['import { start } from "./lib.js";', "function start() {}\nexport { start };"], ['import start from "./lib.js";', "export default () => {};"], ['import run, { start, type T } from "./lib";', "const a = 1;\nexport { a as start, a as default };\nexport type T = 1;"], ['import { start, b } from "./lib.js";', "export const start = () => {}, b = 2;"], ['import { start } from "./lib.js";', 'export * from "./x.js";'], ['import * as start from "./lib.js";', "export const a = 1;"], ['import { start } from "./lib.js";', 'const all = "src/**/*.ts";\nexport function start() {}\nconst more = "**/*";'], ['// import { gone } from "./lib.js";\nimport { start } from "./lib.js";', "export async function start() {}"], ['import { start } from "./other.js";', "start();"], ['import { start } from "lib";\nimport "./lib.js";', "start();"]] as const)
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
    expect(sizes).toEqual([16384, 16384, 16384]);
    expect([text("src/car.js"), text("src/road.js"), text("index.html")]).toEqual(["// part 1\n", "// part 2\n", PAGE]); // nobody wrote over another
    expect(of("team")[0].parts.map((p: any) => p.title)).toEqual(["Car", "Road", "Game"]);
    expect(of("teamend")[0].states.map((s: any) => s.state)).toEqual(["done", "done", "failed"]);
    expect(of("teamend")[1].states[2]).toEqual({ state: "failed", text: "src/game.js was not written" }); // nor by the last step
    expect(of("teamnow").length).toBeGreaterThan(5);
    const end = h.mockState.bodies.at(-1)!.messages;
    expect(JSON.stringify(end)).toContain("Part 2 is there.");
    expect(JSON.stringify(end)).toContain("did not finish");
    expect(end.filter((m: any) => m.role === "user" && !m.content.startsWith("[tokencode note]"))).toHaveLength(1); // the agents' talk stays out of the chat
    // the plan begins like the chat does
    const ask = h.mockState.bodies[0]!;
    expect(ask.tool_choice).toBe("none");
    expect(ask.messages.slice(0, -1)).toEqual(end.slice(0, ask.messages.length - 1));
    expect(of("note").some((e) => /^3 agents wrote .* together\. 1 did not finish\.$/.test(e.text))).toBe(true);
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
    expect(h.mockState.bodies.filter((b: any) => b.tool_choice?.function?.name === "edit_file").length).toBe(2); // the reminder and the new agent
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
    hire: () => { const agent = ++agents; let i = -1; return { ctx: {} as any, agent: { cancel() {}, runTurn: async (text: string, _: unknown, o: any) => {
      if (i < 0) i = +text.match(/You do part (\d)/)![1]! - 1;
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

test("code in a reply is only saved where it clearly belongs", () => {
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
    expect(of("note").some((e) => e.text.startsWith("Not connected yet: Nothing loads clock.js"))).toBe(true);
  });
});
