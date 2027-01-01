import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { toWire } from "../src/inference/client";
import { finishCall, soundArgs } from "../src/inference/cutoff";
import { makeEngine } from "./helpers";

const call = (args: string, name = "edit_file") => ({ id: "a", name, args, source: "native" as const }), none = () => false, there = () => true;

test("keeps the complete lines of a new file, and never half a change to an old one", () => {
  const cut = '{"path":"a/index.html","content":"<html>\\n<p class=\\"x\\">é\\n  <scr';
  expect(JSON.parse(finishCall(call(cut), none)!.call.args)).toEqual({ path: "a/index.html", content: '<html>\n<p class="x">é\n' });
  expect(finishCall(call(cut), there)).toMatchObject({ kept: false, call: { args: "{}" } });
  const more = '{"path":"index.html","append":true,"content":"one\\ntwo\\u00';
  expect(JSON.parse(finishCall(call(more), there)!.call.args)).toEqual({ path: "index.html", append: true, content: "one\n" });
  for (const bad of ['{"path":"ind', '{"path":"a","content":"no line end', '{"content":"a\\nb', '{"path":"a","old_string":"x\\ny']) expect(finishCall(call(bad), none)!.kept).toBe(false);
  expect(finishCall(call('{"path":"a","content":"x"}'), none)).toBeNull();
});

test("half an object is never sent to the server, also not from an old chat", () => {
  const wire: any = toWire([{ role: "user", content: "x" }, { role: "assistant", content: "", tool_calls: [{ id: "a", type: "function", function: { name: "edit_file", arguments: '{"path":"index.html","c' } }] }]);
  expect(wire[1].tool_calls[0].function.arguments).toBe("{}");
  expect(soundArgs('{"a": 1}')).toBe('{"a": 1}'); // unchanged, or the server reads everything again
  expect(soundArgs('{"a":1,}')).toBe('{"a":1}');
});

test("a file that is too long for one reply gets finished in parts", async () => {
  let n = 0;
  const h = await makeEngine({ handler: () => {
    n++;
    if (n === 1) return [{ tool: { index: 0, id: "a", name: "edit_file", args: '{"path":"page.html","content":"<html>\\n<body>\\n<h1>Hel' } }, { finish: "length" }];
    if (n === 2) return [{ tool: { index: 0, id: "b", name: "edit_file", args: '{"path":"page.html","append":true,"content":"<h1>Hello</h1>\\n</body>\\n</h' } }, { finish: "length" }];
    if (n === 3) return [{ tool: { index: 0, id: "c", name: "edit_file", args: '{"path":"page.html","append":true,"content":"</html>\\n"}' } }, { finish: "tool_calls" }];
    return [{ content: "Done." }, { finish: "stop" }];
  } });
  const r = await h.agent.runTurn("make a page", h.ctxMgr);
  expect(r.error).toBeUndefined();
  expect(fs.readFileSync(path.join(h.root, "page.html"), "utf8")).toBe("<html>\n<body>\n<h1>Hello</h1>\n</body>\n</html>\n");
  expect(JSON.stringify(h.mockState.bodies[1].messages)).toContain("NOT finished");
  for (const b of h.mockState.bodies) for (const m of b.messages) for (const c of m.tool_calls ?? []) JSON.parse(c.function.arguments);
});
