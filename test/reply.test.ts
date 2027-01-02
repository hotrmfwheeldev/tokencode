/** The reply comes when the work is done. What a model says to itself on the way is folded away as thinking. */
import { expect, test } from "bun:test";
import { Agent } from "../src/agent";
import { WebUI } from "../src/gui";
import { asks, circling, parts } from "../src/reply";
import { withEngine } from "./helpers";

const call = (path: string) => ({ tool: { index: 0, id: "c", name: "read_file", args: JSON.stringify({ path }) } });
/** What stands in the chat afterwards, and what the engine was asked. */
async function chat(text: string, steps: any[], change: (cfg: any) => void = () => {}) {
  let out: { shown: [string, string][]; told: string[]; choices: any[]; final: string; live: string[] } = null as any;
  await withEngine((_: any, st: any) => steps[st.count - 1] ?? [{ content: "extra" }, { finish: "stop" }], undefined, async (h: any) => {
    change(h.cfg);
    const ui = new WebUI(), live: string[] = [];
    ui.subscribe((l) => live.push(l));
    (h.agent as any).ui = ui;
    const r = await h.agent.runTurn(text, h.ctxMgr);
    out = { live, final: r.finalText, told: h.ctxMgr.all().filter((m: any) => m.kind === "note").map((m: any) => m.msg.content), choices: h.mockState.bodies.map((b: any) => b.tool_choice),
      shown: ui.transcript().map((l) => JSON.parse(l)).filter((e) => /^(text|thinking|note)$/.test(e.type)).map((e) => [e.type, e.text.trim()]) };
  });
  return out;
}

test("text between tool calls is folded, and only the last reply stands in the chat", async () => {
  const r = await chat("Fix the basket", [[{ content: "Let me look at the file first." }, call("package.json"), { finish: "tool_calls" }], [{ content: "So the total is wrong." }, { content: "</think>" }, { content: "\n\nFixed the total." }, { finish: "stop" }]]);
  expect(r.shown).toEqual([["thinking", "Let me look at the file first."], ["thinking", "So the total is wrong."], ["text", "Fixed the total."]]);
  expect(r.final).toBe("Fixed the total.");
  expect(r.live.filter((l) => l.includes('"takeback"')).length).toBe(1);
});

test("an answer to a question comes while it is written, and a stray </think> folds what was before it", async () => {
  const r = await chat("how does the basket add up?", [[{ content: "The user wants" }, { content: " to know it.</thi" }, { content: "nk>\n\nIt adds" }, { content: " the prices." }, { finish: "stop" }]]);
  expect(r.shown).toEqual([["thinking", "The user wants to know it."], ["text", "It adds the prices."]]);
  const two = await chat("how does the basket add up?", [[{ content: "I will look." }, call("package.json"), { finish: "tool_calls" }], [{ content: "It adds the prices." }, { finish: "stop" }]]);
  expect(two.shown).toEqual([["thinking", "I will look."], ["text", "It adds the prices."]]);
});

test("a reply that was all thinking is asked for once more", async () => {
  const r = await chat("Fix the basket", [[{ content: "Everything is fixed.</think>" }, { finish: "stop" }], [{ content: "The basket is fixed." }, { finish: "stop" }]]);
  expect(r.shown).toEqual([["thinking", "Everything is fixed."], ["text", "The basket is fixed."]].map((x, i) => (i ? x : ["thinking", expect.stringContaining("Everything is fixed.")])) as any);
  expect(r.told.some((t) => t.includes("Nothing of that reached the user"))).toBe(true);
  expect(r.final).toBe("The basket is fixed.");
});

const MUTTER = "Actually, maybe the error is at line 48. Let me check the file: maybe there is one at line 5. Hmm, no, that is the other one. Wait, let me look again. ";
test("a model that goes in circles is stopped and has to use a tool", async () => {
  const r = await chat("Fix the basket", [[...Array.from({ length: 60 }, (_, i) => [{ delayMs: 2 }, { content: `${i}. ${MUTTER}` }]).flat(), { finish: "stop" }], [call("package.json"), { finish: "tool_calls" }], [{ content: "Fixed." }, { finish: "stop" }]]);
  expect(r.choices).toEqual(["auto", "required", "auto"]);
  expect(r.shown.filter(([t]) => t !== "thinking")).toEqual([["note", "The model went in circles, so it was told to look or act instead."], ["text", "Fixed."]]);
  expect(r.shown[0]![1].length).toBeLessThan(4000); // of 9,000
});

test("what counts as a question, as circling and as the reply", () => {
  for (const t of ["how does login work?", "what is in src", "is this safe?", "explain the parser"]) expect([t, asks(t)]).toEqual([t, true]);
  for (const t of ["can you make me a game?", "fix the login", "why does it fail? please fix it", "continue"]) expect([t, asks(t)]).toEqual([t, false]);
  expect(circling(MUTTER.repeat(9))).toBe(true);
  expect(circling("I changed the total in basket.js and ran the tests. All of them pass now. ".repeat(30))).toBe(false);
  expect(circling(MUTTER)).toBe(false);
  expect(parts("a</think>b</think>\n c ")).toEqual({ aside: "ab", reply: "c" });
});
