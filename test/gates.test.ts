import { describe, expect, test } from "bun:test";
import { checkIn, cutOff, Gates, leftovers, Proofs, verdict, type Change } from "../src/gates";
import { readFindings } from "../src/review";
import type { ToolResult } from "../src/types";

describe("commands that check something", () => {
  test("are recognised, with the part that says so", () => {
    const names: [string, string | null][] = [
      ["npm test", "npm test"], ["cd app && npm run test:unit -- --bail 2>&1 | tail -20", "npm run test:unit -- --bail"], ["bun test test/a.test.ts", "bun test test/a.test.ts"],
      ["CI=1 npx vitest run", "npx vitest run"], ["python -m pytest -q", "python -m pytest -q"], ["node --test", "node --test"], ["node test/run.js", "node test/run.js"], ["npx tsc --noEmit", "npx tsc --noEmit"],
      ["cargo test --all", "cargo test --all"], ["go vet ./...", "go vet ./..."], [".\\gradlew.bat test", ".\\gradlew.bat test"], ["npm run lint && npm test", "npm run lint && npm test"], ["python test_app.py", "python test_app.py"],
      ["npm install", null], ["npm ci", null], ["npm run dev", null], ["node server.js", null], ["cat test/a.test.ts", null], ["git commit -m 'npm test passes'", null], ["npx vitest --watch", null], ["npm run test:watch", null], ["echo npm test", null],
    ];
    for (const [c, name] of names) expect([c, checkIn(c)?.name ?? null]).toEqual([c, name]);
  });
  test("the exit code only counts where it is the one of the check, and only harmless commands run again", () => {
    expect(checkIn("npm test")).toMatchObject({ sure: true, again: true });
    expect(checkIn("cd a && npm test")).toMatchObject({ sure: true, again: true });
    expect(checkIn("npm test | tail -5")).toMatchObject({ sure: false, again: true });
    expect(checkIn("npm test || true")).toMatchObject({ sure: false, again: true });
    expect(checkIn("npm test; echo done")).toMatchObject({ sure: false });
    expect(checkIn("npm test && git push")).toMatchObject({ again: false });
    expect(checkIn("rm -rf out && npm test")).toMatchObject({ again: false });
  });
  test("what they printed tells where the exit code does not", () => {
    expect(verdict(true, 0, "0 fail")).toBe(true);
    expect(verdict(true, 1, "")).toBe(false);
    expect(verdict(false, 0, "12 pass\n0 fail")).toBe(true);
    expect(verdict(false, 0, "11 pass\n1 fail")).toBe(false);
    expect(verdict(false, 0, "src/a.ts(1,2): error TS2322: no")).toBe(false);
    expect(verdict(false, 0, "hello")).toBe(null);
    expect(verdict(true, 1, 'npm error Missing script: "test"')).toBe(null);
    expect(verdict(true, 1, "'pytest' is not recognized as an internal or external command")).toBe(null);
    expect(verdict(true, 127, "sh: jest: command not found")).toBe(null);
  });
});

describe("changed files", () => {
  const made = (path: string, now: string, before: string | null = null): Change => ({ path, before, now });
  test("gaps that a model left are found, and only new ones", () => {
    const said = (now: string, file = "a.js", before: string | null = null) => leftovers([made(file, now, before)]).length;
    for (const gap of ["// ... rest of the code", "  # ... existing code ...", "<!-- rest of the file stays the same -->", "/* existing styles */", "// Your code here", "// TODO: implement this", "<<<<<<< HEAD", 'throw new Error("Not implemented");', "// … other functions unchanged", "// Add your logic here"]) expect([gap, said(`a();\n${gap}\nb();`)]).toEqual([gap, 1]);
    for (const fine of ["// the rest is padding", "const f = (...rest) => rest;", "# Existing users keep their name", "// TODO ask about the price", "call(...args); // all of them", "=======", "// Add one to the sum", "/* other buttons */ .b { }"]) expect([fine, said(fine)]).toEqual([fine, 0]);
    expect(said("// ... rest of the code\nb();", "a.js", "// ... rest of the code")).toBe(0);
    expect(said("// ... rest of the code", "notes.md")).toBe(0);
    expect(said('it.only("x", () => {})', "a.test.js")).toBe(1);
    expect(said("a", "a.js.orig")).toBe(1);
  });
  test("a file that ends in the middle is found, and nothing is said in doubt", () => {
    expect(cutOff("a.css", ".a { color: red; }\n.b { color:")).toContain("open");
    expect(cutOff("a.css", ".a { content: '{'; } /* { */")).toBe(null);
    expect(cutOff("a.py", 'def f(x):\n    """text {\n    """\n    return {"a": [1, 2]}  # (')).toBe(null);
    expect(cutOff("a.py", "x = foo(1,\n  2")).toContain("bracket");
    expect(cutOff("a.py", 'def f():\n    """text')).toContain("quotes");
    expect(cutOff("i.html", "<html><body><script>let a = 1;")).toContain("<script>");
    expect(cutOff("i.html", "<html><body><p>hi</p></body></html>")).toBe(null);
    expect(cutOff("a.rb", "it's (")).toBe(null);
    expect(cutOff("a.java", "class A { char c = '{'; String s = \"}\"; }")).toBe(null);
  });
});

/** A project of made-up files. `check`: what `npm test` says now. */
function project(level = 0, files: Record<string, string> = { "a.js": "export const a = 1;\n" }) {
  const now = new Map(Object.entries(files)), before = new Map(now), proofs = new Proofs(), ran: string[] = [];
  const p = { check: true, known: "", part: false };
  const shell = (command: string, ok: boolean): ToolResult => ({ ok, output: `$ ${command}\n${ok ? "5 passed" : "1 failed: a is 2"}`, meta: { exitCode: ok ? 0 : 1, ms: 50 } });
  const task = () => new Gates({
    proofs, level, part: p.part, changes: () => [...new Set([...now.keys(), ...before.keys()])].filter((f) => now.get(f) !== before.get(f)).map((f) => ({ path: f, before: before.get(f) ?? null, now: now.get(f) ?? null })),
    files: async () => [...now.keys()], read: (f) => now.get(f) ?? "", exists: (f) => now.has(f), known: () => p.known,
    run: async (args) => { ran.push(String(args.command)); return shell(String(args.command), p.check); },
  });
  let g = task();
  return {
    p, ran, read: (f: string) => now.get(f) ?? "", get g() { return g; }, next() { for (const [f, t] of now) before.set(f, t); g = task(); },
    edit(f: string, text: string) { now.set(f, text); return g.after([{ name: "edit_file", args: {}, result: { ok: true, output: "", meta: { path: f } } }])[0]!; },
    run(command: string, ok = p.check) { return g.after([{ name: "run_shell", args: { command }, result: shell(command, ok) }])[0]!; },
  };
}

describe("the end of a task", () => {
  test("nothing is said while all is well", async () => {
    const t = project(3);
    expect(await t.g.finish()).toBe(null); // nothing changed
    expect(t.edit("a.js", "export const a = 2;\n")).toBe("");
    expect(t.run("npm test")).toBe("");
    expect(await t.g.finish()).toBe(null);
    expect(t.ran).toEqual([]);
  });
  test("a check that ran before the last change is run again without the model", async () => {
    const t = project();
    t.run("npm test");
    t.edit("a.js", "export const a = 2;\n");
    expect(await t.g.finish()).toBe(null);
    expect(t.ran).toEqual(["npm test"]);
    // also in the next task
    t.next(); t.edit("a.js", "export const a = 3;\n"); t.p.check = false;
    expect((await t.g.finish())!.told).toContain("passed before and fails now");
    expect(t.ran).toEqual(["npm test", "npm test"]);
  });
  test("what broke has to be fixed, but a model that cannot do it gets out", async () => {
    const t = project();
    t.run("npm test", true);
    t.edit("a.js", "export const a = 2;\n");
    expect(t.run("npm test", false)).toContain("This passed before your last changes, so they broke it. Changed since then (- is gone, + is new):\na.js:\n-export const a = 1;\n+export const a = 2;");
    t.p.check = false;
    expect((await t.g.finish())!.told).toContain("1 failed: a is 2");
    expect(await t.g.finish()).toBe(null); // it changed nothing since
    expect(t.g.open.join()).toContain("`npm test` fails");
    t.edit("a.js", "export const a = 4;\n");
    expect(await t.g.finish()).not.toBe(null);
    t.edit("a.js", "export const a = 5;\n"); t.p.check = true;
    expect(await t.g.finish()).toBe(null);
    expect(t.g.open).toEqual([]);
  });
  test("who uses a function that changed is told after the step, once", async () => {
    const t = project(0, { "a.js": "export function area(w, h) {\n  return w * h;\n}\n", "b.js": 'import { area } from "./a.js";\nconsole.log(area(1, 2));\n' }), step = { name: "edit_file", result: { ok: true, output: "", meta: { path: "a.js" } } };
    t.edit("a.js", "export function area({ w, h }) {\n  return w * h;\n}\n");
    expect(await t.g.users([step])).toContain("b.js:2: console.log(area(1, 2));");
    expect(await t.g.users([step])).toBe("");
    t.edit("a.js", "export function area({ w, h }) {\n  return h * w;\n}\n");
    expect(await t.g.users([step])).toBe("");
    t.p.part = true; t.next(); t.edit("a.js", "export function area(size) {\n  return 1;\n}\n");
    expect(await t.g.users([step])).toBe("");
  });
  test("tests that use the change and have not run are asked for, once", async () => {
    const t = project(0, { "a.js": "export const a = 1;\n", "b.js": 'export { a } from "./a.js";\n', "test/a.test.js": 'import { a } from "../a.js";\ntest("a", () => {});\n', "test/b.test.js": 'import { a } from "../b.js";\ntest("b", () => {});\n' });
    t.edit("a.js", "export const a = 2;\n"); t.run("node --test test/a.test.js");
    const h = (await t.g.finish())!;
    expect(h.told).toBe("You are not done: these tests use what you changed, but have not run since: test/b.test.js. Run them too: `node --test test/b.test.js`. Read the output and fix what is wrong in the code.");
    expect(h.said).toBe("Not done yet: a test that uses the change has not run.");
    expect(await t.g.finish()).toBe(null);
    t.next(); t.edit("a.js", "export const a = 3;\n"); t.run("npm test");
    expect(await t.g.finish()).toBe(null);
    t.next(); t.edit("a.js", "export const a = 4;\n"); t.run("node --test test/b.test.js"); t.run("node --test test/a.test.js");
    expect(await t.g.finish()).toBe(null);
  });
  test("parts of a changed file that the model has not seen are named once", async () => {
    const long = Array.from({ length: 20 }, (_, i) => `    step(${i});`).join("\n"), js = `class A {\n  put(x) {\n    this.all.push(x);\n  }\n  work() {\n${long}\n  }\n  clear() {\n    this.all = [];\n  }\n}\n`, t = project(0, { "a.js": js });
    const step = { name: "edit_file", result: { ok: true, output: "", meta: { path: "a.js" } } };
    t.edit("a.js", js.replace("push(x)", "push([x])"));
    expect(await t.g.users([step])).toContain("line 27, `clear()`: `all`");
    t.edit("a.js", js.replace("push(x)", "push([x, 1])"));
    expect(await t.g.users([step])).toBe("");
    t.next(); t.g.after([{ name: "read_file", args: {}, result: { ok: true, output: t.read("a.js") } }]);
    t.edit("a.js", js.replace("push(x)", "push([x, 2])"));
    expect(await t.g.users([step])).toBe("");
  });
  test("a failure behind a pipe is not hidden by the exit code", () => {
    const t = project(), run = (command: string, output: string) => t.g.after([{ name: "run_shell", args: { command }, result: { ok: true, output, meta: { exitCode: 0, ms: 5 } } }])[0]!;
    expect(run("npm test 2>&1 | tail -40", "# pass 3\n# fail 2")).toContain("This failed. The exit code 0");
    expect(run("npm test 2>&1 | tail -40", "# pass 5\n# fail 0")).toBe("");
    expect(run("npm test", "0 failed")).toBe("");
  });
  test("a check that never passed holds the task only once at low levels", async () => {
    const t = project();
    t.edit("a.js", "export const a = 2;\n"); t.p.check = false; t.run("npm test", false);
    expect((await t.g.finish())!.told).toContain("failed before your work already");
    t.edit("a.js", "export const a = 3;\n");
    expect(await t.g.finish()).toBe(null);
    // and the next task not at all
    t.next(); t.ran.length = 0; t.edit("a.js", "export const a = 4;\n");
    expect(await t.g.finish()).toBe(null);
    expect(t.ran).toEqual([]);
  });
  test("a command that does more than check is left to the model", async () => {
    const t = project();
    t.run("npm test && git commit -am x");
    t.edit("a.js", "export const a = 2;\n");
    expect((await t.g.finish())!.told).toContain("Run `npm test` now");
    expect(t.ran).toEqual([]);
    expect(await t.g.finish()).toBe(null);
  });
  test("the project's own check is asked for from high on, and looking at files is no check", async () => {
    for (const level of [0, 1]) {
      const t = project(level);
      t.p.known = "npm test";
      t.edit("a.js", "export const a = 2;\n"); t.run("cat a.js");
      expect(!!(await t.g.finish())).toBe(level > 0);
      expect(t.g.untried).toBe(!level);
      t.run("node a.js");
      expect(t.g.untried).toBe(false);
    }
  });
  test("syntax errors are told at once and hold the task", async () => {
    const t = project();
    expect(t.edit("a.js", "export const a = (1;\n")).toContain("syntax error");
    expect((await t.g.finish())!.told).toContain("syntax error");
    t.edit("a.js", "export const a = (1);\n");
    expect(await t.g.finish()).toBe(null);
  });
  test("what does not fit together is told once, and only if the task brought it about", async () => {
    const t = project(0, { "a.js": "export const a = 1;\n", "b.js": 'import { a } from "./a.js";\nimport { c } from "./gone.js";\n', "i.html": '<link rel="icon" href="gone.ico"><script type="module" src="b.js"></script>' });
    t.edit("b.js", 'import { a } from "./a.js";\nimport { c } from "./gone.js";\na;\n');
    t.edit("i.html", '<link rel="icon" href="gone.ico"><script type="module" src="b.js"></script>\n');
    expect(await t.g.finish()).toBe(null);
    t.edit("a.js", "export const other = 1;\n");
    const told = (await t.g.finish())!.told;
    expect(told).toContain("b.js imports a from ./a.js");
    expect(told).not.toContain("gone");
    expect(await t.g.finish()).toBe(null);
  });
  test("an agent of a swarm answers for its own files only", async () => {
    const t = project(0, { "a.js": "1;\n" });
    t.p.part = true; t.next();
    t.run("npm test", false);
    t.edit("b.js", 'import { c } from "./later.js";\nc();\n');
    expect(await t.g.finish()).toBe(null);
    t.edit("b.js", "// ... rest of the code\n");
    expect(await t.g.finish()).not.toBe(null);
  });
  test("one look after the other is pointed out, at most twice", () => {
    const t = project(), look = () => t.g.after([{ name: "read_file", args: {}, result: { ok: true, output: "" } }])[0]!;
    const said = Array.from({ length: 40 }, look).filter(Boolean);
    expect(said.length).toBe(2);
    expect(said[0]).toContain("one call per response");
  });
  test("files written with a command are pointed out once", () => {
    const t = project();
    expect(t.run("sed -i 's/a/b/' a.js")).toContain("edit_file");
    expect(t.run("sed -i 's/a/b/' a.js")).toBe("");
    expect(project().run("node a.js > out.txt")).toBe("");
  });
});

test("findings have to point at something real", () => {
  const files: Record<string, string> = { "a.js": "function f(x) {\n  return x / 0;\n}\n" }, read = (f: string) => files[f] ?? "", exists = (f: string) => f in files;
  const one = (o: object) => ({ file: "a.js", line: "return x / 0;", problem: "It divides by zero for every input.", kind: "wrong", seen: false, ...o });
  const n = (...all: object[]) => readFindings(JSON.stringify({ findings: all }), read, exists).length;
  expect(n(one({}))).toBe(1);
  expect(n(one({ line: "2 |   return  x / 0;" }), one({ problem: "The same line once more, said differently." }))).toBe(1);
  expect(n(one({ line: "return x / 1;" }))).toBe(0); // made up
  expect(n(one({ kind: "taste" }), one({ file: "b.js" }), one({ line: "" }), one({ problem: "bad" }))).toBe(0);
  expect(n(one({ file: "b.js", line: "", kind: "missing", problem: "There is no test, though one was asked for." }))).toBe(1);
  expect(readFindings("no idea", read, exists)).toEqual([]);
});
