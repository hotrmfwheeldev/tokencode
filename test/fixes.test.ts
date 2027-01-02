import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { accessOf, conflicts } from "../src/access";
import { loadConfig } from "../src/config";
import { startGui, WebUI } from "../src/gui";
import { InferenceClient, toWire } from "../src/inference/client";
import { bareCalls, parseTextCalls } from "../src/inference/strictcalls";
import { createLogger } from "../src/log";
import { editFileTool } from "../src/tools/edit";
import { safeResolve } from "../src/util";
import { withEngine } from "./helpers";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "tokencode-fix-"));

describe("regressions", () => {
  test("replacement text is literal", async () => {
    const root = tmp();
    fs.writeFileSync(path.join(root, "a"), "X");
    await editFileTool.run({ path: "a", old_string: "X", new_string: "$$ $& $'" }, { root, markRepoDirty() {} } as any);
    expect(fs.readFileSync(path.join(root, "a"), "utf8")).toBe("$$ $& $'");
  });
  test("quoted examples are never executed", () => {
    expect(parseTextCalls('```json\n{"name":"run_shell","arguments":{"command":"x"}}\n```').calls).toHaveLength(0);
  });
  test("dangling links cannot be written through", () => {
    const root = tmp();
    fs.symlinkSync(path.join(os.tmpdir(), "nowhere-" + Math.random()), path.join(root, "l"));
    expect(() => safeResolve(root, "l")).toThrow();
  });
  test("project config cannot set shell or endpoint", () => {
    const root = tmp();
    fs.writeFileSync(path.join(root, ".tokencode.json"), '{"shell":"/tmp/x","endpoint":"http://evil/v1/chat/completions"}');
    const c = loadConfig(root).config;
    expect([c.shell, c.endpoint].join()).not.toContain("/tmp/x");
    expect(c.endpoint).not.toContain("evil");
  });
  test("commands run in order; reads stay parallel", () => {
    const shell = accessOf("run_shell", {}, "/r");
    expect(conflicts(shell, shell)).toBe(true);
    expect(conflicts(accessOf("read_file", { path: "a" }, "/r"), accessOf("read_file", { path: "a" }, "/r"))).toBe(false);
  });
  test("one system message and reasoning is sent back", () => {
    const w = toWire([{ role: "system", content: "a" }, { role: "system", content: "b" }, { role: "assistant", content: "c", reasoning: "r" }]) as any[];
    expect(w.map((m) => m.role)).toEqual(["system", "assistant"]);
    expect(w[1].reasoning_content).toBe("r");
  });
});

test("gui requires the token and stays inside the project", async () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, "p.svg"), "<svg/>");
  const url = new URL(startGui(new WebUI(), { root, port: 0, cfg: {} } as any));
  const get = (p: string, t = url.searchParams.get("t")) => fetch(`${url.origin}${p}${p.includes("?") ? "&" : "?"}t=${t}`);
  expect((await get("/file?path=p.svg", "wrong")).status).toBe(403);
  const ok = await get("/file?path=p.svg");
  expect(ok.headers.get("content-type")).toBe("image/svg+xml");
  expect(ok.headers.get("content-security-policy")).toContain("sandbox");
  expect((await get("/file?path=../../etc/passwd")).status).toBe(404);
});

test("vision: a viewed image is sent to the model as image content", async () => {
  const { buildEngine } = await import("./vision-helper");
  const sent = await buildEngine();
  const parts = sent[1].messages.at(-1).content;
  expect(parts[1].image_url.url.startsWith("data:image/png;base64,")).toBe(true);
});

test("a demanded call counts when it is written as text, and nobody waits for the empty lines after it", async () => {
  const names = ["edit_file"], call = '{\n  "name": "edit_file",\n  "arguments": {"path": "a.js", "content": "if (x) {\\n}"}\n}', of = (t: string) => bareCalls(t, names, true).map((c) => JSON.parse(c.args).path);
  for (const t of [call, `\`\`\`json\n${call}\n\`\`\`\n\n\n`, `Here is the file:\n\n\`\`\`json\n${call}\n\`\`\``, `I write it now.\n${call}`, call.replace("edit_file", "write_file"), `<tools>\n${call}\n</tools>`]) expect([t, of(t)]).toEqual([t, ["a.js"]]);
  for (const t of [`\`\`\`js\nconst a = [\n  1];\n{ b(); }\n\`\`\``, call.slice(0, -3), `${call.replace("edit_file", "run_shell").replace("content", "command")}`, "I will write it.", ""]) expect([t, of(t)]).toEqual([t, []]);

  const blank = Array.from({ length: 400 }, () => [{ delayMs: 2 }, { content: "\n" }]).flat(), file = "```js\nconst a = 1;\n```";
  for (const text of [`\`\`\`json\n${call}\n\`\`\``, file]) await withEngine(() => [{ content: text }, ...blank, { finish: "length" }], undefined, async (h: any) => {
    const client = new InferenceClient(h.cfg, createLogger(null, "x"), h.metrics), at = performance.now(), ask = { messages: [{ role: "user", content: "x" }], tools: h.registry.toOpenAI() };
    const r = await client.chat({ ...ask, must: "edit_file" } as any);
    expect(performance.now() - at).toBeLessThan(500);
    expect([r.toolCalls.map((c: any) => JSON.parse(c.args).path), r.content]).toEqual(text === file ? [[], file] : [["a.js"], ""]);
  });
});

test("a reply that is only tool calls in plain JSON runs, anything else stays an answer", () => {
  const tools = ["read_file", "edit_file"], of = (t: string) => bareCalls(t, tools).map((c) => [c.name, JSON.parse(c.args)]);
  const dory = '{\n  "name": "read_file",\n  "arguments": {"path": "index.html"}\n}\n{\n  "name": "read_file",\n  "arguments": {"path": "clock.js"}\n}';
  expect(of(dory)).toEqual([["read_file", { path: "index.html" }], ["read_file", { path: "clock.js" }]]);
  expect(of(`[${dory.replace("}\n{", "},\n{")}]`)).toHaveLength(2);
  expect(of('{"name":"edit_file","arguments":"{\\"path\\":\\"a.js\\",\\"content\\":\\"if (x) { y(\\\\\\"}\\\\\\") }\\"}"}')).toEqual([["edit_file", { path: "a.js", content: 'if (x) { y("}") }' }]]);
  for (const t of [`Like this: ${dory}`, `${dory} and so on`, "```json\n" + dory + "\n```", dory.slice(0, -4), '{"name":"run_shell","arguments":{"command":"x"}}', '{"name":"read_file"}', '{"name":"read_file","arguments":{},"version":"1.0"}', '{"name":"my-app","version":"1.0"}', "", "[]", "{}"])
    expect([t, of(t)]).toEqual([t, []]);
});
