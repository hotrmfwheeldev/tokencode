import { expect, test } from "bun:test";
import fs from "node:fs";
import { stuck } from "../src/inference/loops";
import { makeEngine } from "./helpers";

const loop = "Check: **`player`'s `vanilla`**? No.\n\n".repeat(60);

test("notices repeating, but not ordinary text and code", () => {
  expect(stuck("I should look at the file. " + loop)).toBe(true);
  expect(stuck(Array.from({ length: 60 }, (_, i) => ["Maybe a.", "Maybe b, or not.", "Wait, no."][(i * i) % 3]).join("\n"))).toBe(true);
  expect(stuck(loop.slice(0, 150))).toBe(false);
  for (const f of ["src/gui.html", "src/tune.ts", "README.md", "window/main.cpp", "bun.lock", "installer/test.ps1"]) {
    const text = fs.readFileSync(`${import.meta.dir}/../${f}`, "utf8");
    for (let i = 600; i < text.length; i += 400) if (stuck(text.slice(0, i))) throw new Error(`${f} at ${i}`);
  }
  const rows = "  { name: \"\", value: 0 },\n".repeat(25); // meant
  expect(stuck(rows, true)).toBe(false);
  expect(stuck("-".repeat(5000))).toBe(false);
});

test("a stuck model is stopped, tried again differently, and its loop is forgotten", async () => {
  let n = 0;
  const pieces = loop.match(/[\s\S]{1,20}/g)!.map((reasoning) => ({ reasoning }));
  const h = await makeEngine({ handler: () => (++n <= 2 ? [...pieces, { content: "never seen" }, { finish: "stop" }] : [{ content: "Done." }, { finish: "stop" }]) });
  const r = await h.agent.runTurn("go", h.ctxMgr), sent = h.mockState.bodies;
  expect(r.error).toBeUndefined();
  expect(sent.length).toBe(3);
  expect("temperature" in sent[0]).toBe(false); // the model's own
  expect(sent[1]).toMatchObject({ presence_penalty: 1.5, temperature: 1, chat_template_kwargs: { preserve_thinking: true } });
  expect(sent[2].chat_template_kwargs.enable_thinking).toBe(false);
  expect(sent[2].messages).toEqual(sent[0].messages);
  expect(JSON.stringify(h.ctxMgr.messages())).not.toContain("vanilla");
});

test("gives up after that, and says what to do", async () => {
  const h = await makeEngine({ handler: () => [{ reasoning: loop }, { reasoning: "x" }, { finish: "stop" }] });
  expect((await h.agent.runTurn("go", h.ctxMgr)).error).toContain("repeating itself");
  expect(h.mockState.bodies.length).toBe(3);
});
