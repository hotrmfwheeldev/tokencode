import fs from "node:fs";
import path from "node:path";
import { expect, test } from "bun:test";
import { levelsOf, thinkingFields, thinksOf, usualLevel } from "../src/thinking";
import { InferenceClient } from "../src/inference/client";
import { createLogger } from "../src/log";
import { LOOSER } from "../src/inference/loops";
import { look } from "../src/review";
import { withEngine } from "./helpers";

// what llama.cpp b13806 says with Qwen4 35B loaded
const qwen4 = thinksOf({ chat_template: "{%- if enable_thinking is defined -%}", chat_template_caps: { reasoning_effort_levels: ["low", "high", "xhigh"], reasoning_effort_rejected: ["minimal", "medium", "max"] } })!;
const switchable = thinksOf({ chat_template: "{% if enable_thinking %}", chat_template_caps: {} })!;
const graded = thinksOf({ chat_template: "{{ reasoning_effort }}", chat_template_caps: { reasoning_effort_levels: ["low", "medium", "high"] } })!;

test("each model offers the levels it can do", () => {
  expect(levelsOf(qwen4)).toEqual(["off", "very low", "low", "high", "extra high", "ultra"]);
  expect(levelsOf(switchable)).toEqual(["off", "very low", "low", "high", "ultra"]);
  expect(levelsOf(graded)).toEqual(["very low", "low", "medium", "high", "ultra"]);
  expect([usualLevel(qwen4), usualLevel(graded)]).toEqual(["high", "medium"]);
  for (const props of [null, {}, { chat_template: "{{ messages }}", chat_template_caps: { reasoning_effort_levels: [] } }]) expect(levelsOf(thinksOf(props))).toEqual([]);
});

test("a level becomes what the model understands, and nothing it would refuse", () => {
  const effort = (t: typeof qwen4) => levelsOf(t).map((l) => thinkingFields(t, l).reasoning_effort);
  expect(effort(qwen4)).toEqual(["none", "low", "low", "high", "xhigh", "xhigh"]);
  expect(effort(switchable)).toEqual(["none", undefined, undefined, undefined, undefined]);
  expect(effort(graded)).toEqual(["low", "low", "medium", "high", "high"]);
  expect(thinkingFields(qwen4, "very low")).toMatchObject({ thinking_budget_tokens: 160 });
  expect(thinkingFields(qwen4, "low").thinking_budget_tokens).toBeUndefined();
  expect(thinkingFields(switchable, "low").thinking_budget_tokens).toBe(1000);
  for (const [t, l] of [[null, "high"], [qwen4, null], [qwen4, "medium"], [graded, "off"]] as const) expect(thinkingFields(t, l)).toEqual({});
});

test("requests carry the level, except where thinking is switched off after a loop", async () => {
  const sent: any[] = [];
  await withEngine((body: any) => { sent.push(body); return [{ content: "Hi." }, { finish: "stop" }]; }, undefined, async (h) => {
    h.cfg.thinks = qwen4;
    await h.agent.runTurn("explain the code in src", h.ctxMgr);
    h.cfg.thinking = "extra high";
    await h.agent.runTurn("explain it again", h.ctxMgr);
    await new InferenceClient(h.cfg, createLogger(null, "t"), h.metrics).chat({ messages: [{ role: "user", content: "x" }], sampling: LOOSER[1] });
  });
  expect(sent.map((b) => b.reasoning_effort)).toEqual([undefined, "xhigh", undefined]);
  expect(sent[2].chat_template_kwargs.enable_thinking).toBe(false);
});

const edit = (id: string, path: string, content: string) => [{ tool: { index: 0, id, name: "edit_file", args: JSON.stringify({ path, content }) } }, { finish: "tool_calls" }];
const say = (content: string) => [{ content }, { finish: "stop" }];

test("from extra high on, somebody looks at finished work, and the reply waits for that", async () => {
  const car = "export const car = 1;\nexport const wheels = () => car * 4;\nexport const doors = () => car * 5;\n";
  for (const [level, looks] of [["high", 0], ["extra high", 1], ["ultra", 2]] as const) {
    const sent: any[] = [], briefs: string[] = [];
    await withEngine((body: any, st) => { sent.push(body); return st.count === 1 ? edit("a", "src/car.ts", car) : st.count === 2 ? say("Done.") : st.count === 4 ? edit("b", "src/car.ts", car.replace("5", "4")) : say(`Done ${st.count}.`); }, undefined, async (h) => {
      Object.assign(h.cfg, { thinks: qwen4, thinking: level });
      const r = await h.agent.runTurn("add a car", h.ctxMgr, { look: async (brief) => { briefs.push(brief); return [{ file: "src/car.ts", line: "", problem: "The car has five doors.", seen: false }]; } });
      expect([level, briefs.length]).toEqual([level, looks]);
      expect(sent[2].messages.at(-1).content).toContain("Run `npm test` now"); // the project has one
      if (!looks) return expect(r.finalText).toBe("Done 3.");
      expect(briefs[0]).toContain("add a car");
      expect(briefs[0]).toContain("car * 5");
      expect(sent[3].messages.at(-1).content).toContain("The car has five doors.");
      if (looks === 2) expect(briefs[1]).toContain("car * 4;");
      expect(r.finalText).toBe(`Done ${sent.length}.`);
      // a question changes nothing, so nobody looks
      await h.agent.runTurn("what does the code in src do?", h.ctxMgr, { look: async (b) => { briefs.push(b); return []; } });
      expect(briefs.length).toBe(looks);
    });
  }
});

test("whoever looks has a chat of its own, changes nothing, and names real lines", async () => {
  const sent: any[] = [];
  const found = { findings: [{ file: "src/util.ts", line: "return a + b;", problem: "Adding strings joins them instead.", kind: "wrong", seen: true }, { file: "src/util.ts", line: "return a - b;", problem: "This line does not exist at all.", kind: "wrong", seen: true }] };
  await withEngine((body: any, st) => { sent.push(body); return st.count === 1 ? edit("a", "src/util.ts", "nothing") : body.response_format ? say(JSON.stringify(found)) : say("Strings are joined."); }, undefined, async (h) => {
    Object.assign(h.cfg, { thinks: qwen4, thinking: "ultra" });
    const read = (f: string) => fs.readFileSync(path.join(h.root, f), "utf8"), before = read("src/util.ts"), said: string[] = [];
    const r = await look({ brief: "Look at this.", cfg: h.cfg, signal: new AbortController().signal, hire: () => ({ agent: h.agent, ctx: h.ctxMgr }), read, exists: (f) => fs.existsSync(path.join(h.root, f)), now: (t) => said.push(t) });
    expect(r).toEqual([{ file: "src/util.ts", line: "return a + b;", problem: "Adding strings joins them instead.", seen: true }]);
    expect(read("src/util.ts")).toBe(before);
    expect(sent[1].messages.at(-1).content).toContain("You only look at this work");
  });
});
