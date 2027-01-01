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
import { owners, partText, readPlan, seatsFor, type Plan } from "../src/swarm";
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
  expect(read([p("A", "a.js")])).toBeNull(); // one part is no swarm
  for (const bad of ["", "no json", "{}", '{"parts":[{"files":"a"}]}']) expect(readPlan(bad, 4)).toBeNull();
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

test("over the real server: split up, built at the same time, put together", async () => {
  let together = 0, most = 0;
  await withEngine((body: any, st) => {
    const last = body.messages.at(-1), all = JSON.stringify(body.messages), part = Number(all.match(/You do part (\d)/)?.[1] ?? 0);
    if (body.response_format) return [{ content: JSON.stringify(plan) }, { finish: "stop" }];
    if (!part) return [{ content: "The car game is complete." }, { finish: "stop" }];
    if (last.role === "user") { together++; most = Math.max(most, together); }
    const call = (file: string) => ({ tool: { index: 0, id: `c${st.count}`, name: "edit_file", args: JSON.stringify({ path: file, content: `// part ${part}\n` }) } });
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
    expect([text("src/car.js"), text("src/road.js"), text("index.html")]).toEqual(["// part 1\n", "// part 2\n", "// part 3\n"]); // nobody wrote over another
    expect(of("team")[0].parts.map((p: any) => p.title)).toEqual(["Car", "Road", "Game"]);
    expect(of("teamend")[0].states.map((s: any) => s.state)).toEqual(["done", "done", "failed"]);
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
  });
});

const split = (body: any) => ({ last: body.messages.at(-1), part: Number(JSON.stringify(body.messages).match(/You do part (\d)/)?.[1] ?? 0) });
const write = (id: number, file: string, content: string) => [{ tool: { index: 0, id: `c${id}`, name: "edit_file", args: JSON.stringify({ path: file, content }) } }, { finish: "tool_calls" }];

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
