import { expect, test } from "bun:test";
import { levelsOf, thinkingFields, thinksOf, usualLevel } from "../src/thinking";
import { InferenceClient } from "../src/inference/client";
import { createLogger } from "../src/log";
import { LOOSER } from "../src/inference/loops";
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

test("ultra looks at its work once more, but only after it changed something", async () => {
  const sent: any[] = [];
  await withEngine((body: any, st) => {
    sent.push(body);
    return st.count === 2 ? [{ tool: { index: 0, id: "a", name: "edit_file", args: JSON.stringify({ path: "src/car.ts", content: "export const car = 1;\n" }) } }, { finish: "tool_calls" }] : [{ content: `Done ${st.count}.` }, { finish: "stop" }];
  }, undefined, async (h) => {
    h.cfg.thinks = qwen4;
    h.cfg.thinking = "ultra";
    await h.agent.runTurn("what does the code in src do?", h.ctxMgr);
    expect(sent).toHaveLength(1);
    const r = await h.agent.runTurn("add a car", h.ctxMgr);
    expect(sent).toHaveLength(4); // the edit, "done", and the check
    expect(JSON.stringify(sent[3].messages)).toContain("strict reviewer");
    expect(r.finalText).toBe("Done 4.");
  });
});
