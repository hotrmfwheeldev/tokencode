import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { benchmark, grade, keep, results, TASKS } from "../src/bench";
import { makeEngine, rmTree } from "./helpers";

const SOLVED: Record<string, Record<string, string>> = {
  function: { "duration.js": `export function toSeconds(t) { const m = /^\\s*(?:(\\d+)\\s*h)?\\s*(?:(\\d+)\\s*m)?\\s*(?:(\\d+)\\s*s)?\\s*$/.exec(t); return m && (m[1] || m[2] || m[3]) ? (m[1] || 0) * 3600 + (m[2] || 0) * 60 + +(m[3] || 0) : null; }` },
  bug: { "cart.js": `export function total(items, discount = 0) { let sum = 0; for (const i of items) sum += i.price * i.qty; sum -= sum * discount / 100; return Math.round(sum + (sum >= 5000 ? 0 : 499)); }` },
  files: {
    "store.js": `const notes = []; let next = 1; export const add = (text) => { const n = { id: next++, text }; notes.push(n); return n; }; export const all = () => [...notes.filter((n) => n.pinned), ...notes.filter((n) => !n.pinned)]; export const pin = (id) => { const n = notes.find((x) => x.id === id); if (n) n.pinned = true; return n; };`,
    "format.js": "export const line = (n) => `#${n.id} ${n.text}${n.pinned ? ' *' : ''}`;",
    "app.js": `import { add, all, pin } from "./store.js"; import { line } from "./format.js"; export function run(c, a) { if (c === "add") return line(add(a)); if (c === "list") return all().map(line).join("\\n"); if (c === "pin") { const n = pin(a); return n ? line(n) : "no such note"; } return "unknown command"; }`,
  },
  parser: { "csv.js": `export function parse(t) { const rows = []; let row = [], f = "", q = false, any = false; for (let i = 0; i < t.length; i++) { const c = t[i]; if (q) { if (c === '"') { if (t[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; } else if (c === '"') { q = true; any = true; } else if (c === ",") { row.push(f); f = ""; any = true; } else if (c === "\\n" || (c === "\\r" && t[i + 1] === "\\n")) { if (c === "\\r") i++; row.push(f); rows.push(row); row = []; f = ""; any = false; } else { f += c; any = true; } } if (any) { row.push(f); rows.push(row); } return rows; }` },
  async: { "pool.js": `export async function pool(jobs, limit) { const out = []; let at = 0; const work = async () => { while (at < jobs.length) { const i = at++; try { out[i] = { ok: true, value: await jobs[i]() }; } catch (error) { out[i] = { ok: false, error }; } } }; await Promise.all(Array.from({ length: limit }, work)); return out; }` },
};
let home: string, before: string | undefined;
beforeAll(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode bench ")); before = process.env.TOKENCODE_HOME; process.env.TOKENCODE_HOME = home; });
afterAll(() => { if (before === undefined) delete process.env.TOKENCODE_HOME; else process.env.TOKENCODE_HOME = before; fs.rmSync(home, { recursive: true, force: true }); });
const folder = (files: Record<string, string>) => {
  const dir = fs.mkdtempSync(path.join(home, "t "));
  for (const [f, text] of Object.entries({ "package.json": '{"type":"module"}', ...files })) fs.writeFileSync(path.join(dir, f), text);
  return dir;
};

test.each(TASKS.map((t) => [t.id, t] as const))("%s: a right answer passes, the starting point does not", async (id, t) => {
  expect(await grade(folder({ ...t.files, ...SOLVED[id] }), t)).toMatchObject({ ok: true });
  expect((await grade(folder(t.files), t)).ok).toBe(false);
});

test("code that hangs, crashes or prints a fake score fails", async () => {
  const t = TASKS[0]!;
  expect(await grade(folder({ "duration.js": "while (true) {}\nexport const toSeconds = 1;" }), t, 800)).toMatchObject({ ok: false, note: "The code did not finish." });
  expect(await grade(folder({}), t)).toEqual({ ok: false, note: "duration.js was not created." });
  expect((await grade(folder({ "duration.js": "export const toSeconds = (;" }), t)).ok).toBe(false);
  expect((await grade(folder({ "duration.js": 'console.log("9 9"); process.exit(0);' }), t)).ok).toBe(false);
});

test("a full run uses file tools only, cleans up and keeps one result per model", async () => {
  const offered = new Set<string>();
  const h = await makeEngine({ handler: (body: any) => {
    for (const x of body.tools ?? []) offered.add(x.function.name);
    const text = JSON.stringify(body.messages), last = body.messages.at(-1);
    if (!body.tools) return [{ content: "some words" }, { finish: "stop" }];
    if (last.role !== "tool" && text.includes("duration.js")) return [{ tool: { index: 0, id: "a", name: "edit_file", args: JSON.stringify({ path: "duration.js", content: SOLVED.function!["duration.js"] }) } }, { finish: "tool_calls" }];
    return [{ content: "Done." }, { finish: "stop" }];
  } });
  const temp = () => fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith("tokencode-benchmark-")).length, count = temp();
  const r = await benchmark(h.cfg, { engine: "e", model: "m" }, new AbortController().signal, () => {}, TASKS.slice(0, 2));
  expect(r.tasks.map((t) => t.ok)).toEqual([true, false]);
  expect([...offered].sort()).toEqual(["edit_file", "list_files", "outline", "read_file", "search_code"]);
  expect(temp()).toBe(count);
  keep({ ...r, passed: 0 }); keep(r); keep({ ...r, model: "better", passed: 2 });
  expect(results().map((x) => [x.model, x.passed])).toEqual([["better", 2], ["m", 1]]);
  await h.closeMock(); await rmTree(h.root);
});

test("an empty reply is reported as a failure, not as a score", async () => {
  const h = await makeEngine({ handler: () => [{ finish: "stop" }] });
  expect(await benchmark(h.cfg, { engine: "e", model: "m" }, new AbortController().signal, () => {})).toMatchObject({ error: "The model gave an empty reply.", tasks: [] });
  await h.closeMock(); await rmTree(h.root);
});

test("stopping ends the run", async () => {
  const stop = new AbortController();
  const h = await makeEngine({ handler: () => [{ content: "Done." }, { finish: "stop" }] });
  await expect(benchmark(h.cfg, { engine: "e", model: "m" }, stop.signal, (_s, n) => n === 1 && stop.abort())).rejects.toThrow();
  await h.closeMock(); await rmTree(h.root);
});
