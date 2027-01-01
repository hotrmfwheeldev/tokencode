import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { accessOf, conflicts } from "../src/access";
import { loadConfig } from "../src/config";
import { startGui, WebUI } from "../src/gui";
import { toWire } from "../src/inference/client";
import { parseTextCalls } from "../src/inference/strictcalls";
import { editFileTool } from "../src/tools/edit";
import { safeResolve } from "../src/util";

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
