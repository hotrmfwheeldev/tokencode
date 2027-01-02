import { expect, test } from "bun:test";
import { condense, shorten } from "../src/tools/condense";

const many = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i)).join("\n");
const frames = "    price (file:///p/lib.mjs:1:51)\n    Test.run (node:internal/test_runner/test:1047:25)\n    async Test.processPendingSubtests (node:internal/test_runner/test:744:7)";

test("Node's test runner: what passed goes, failures with the same cause are named, a different one is shown", () => {
  const ok = (i: number) => `# Subtest: item ${i}\nok ${i} - item ${i}\n  ---\n  duration_ms: 1.5\n  type: 'test'\n  ...`;
  const bad = (i: number, error = `no price for ${i}`) => `# Subtest: item ${i}\nnot ok ${i} - item ${i}\n  ---\n  duration_ms: 0.2\n  type: 'test'\n  failureType: 'testCodeFailure'\n  error: '${error}'\n  stack: |-\n${frames}\n  ...`;
  const text = `TAP version 13\n${many(60, (i) => (i % 2 ? bad(i) : ok(i)))}\n# Subtest: odd one\nnot ok 61 - odd one\n  ---\n  error: 'x is undefined'\n  expected: 5\n  ...\n${many(30, (i) => bad(i + 62))}\n1..91\n# tests 91\n# fail 61`;
  const t = condense("npm test", text);
  expect(t.length).toBeLessThan(text.length / 5);
  expect(t).toContain("[30 passing-test lines omitted]");
  expect(t).not.toMatch(/node:internal|duration_ms|Subtest|^ok /m);
  expect(t).toContain("price (file:///p/lib.mjs:1:51)");
  for (const i of [1, 3, 59, 62, 91]) expect(t).toContain(`not ok ${i} - item ${i}\n`);
  expect(t.match(/no price for/g)!.length).toBeLessThan(5);
  expect(t).toContain("x is undefined");
  expect(t).toContain("# fail 61");
});

test("Bun, Jest and pytest", () => {
  const bun = many(40, (i) => `1 | expect(price(${i})).toBe(${i});\n             ^\nerror: expect(received).toBe(expected)\n\nExpected: ${i}\nReceived: ${i + 1}\n\n      at <anonymous> (/p/b.test.mjs:2:98)\n(fail) item ${i} [0.0${i}ms]`);
  const jest = many(40, (i) => `  ● shop › item ${i}\n\n    expect(received).toBe(expected)\n\n    Expected: ${i}\n    Received: ${i + 1}\n\n      at Object.<anonymous> (a.test.js:3:20)\n      at run (/p/node_modules/jest-circus/build/utils.js:3:4)\n`);
  const py = many(40, (i) => `____________ test_item_${i} ____________\n\n    def test_item():\n>       assert price(${i}) == ${i}\nE       assert ${i + 1} == ${i}\n\ntest_shop.py:12: AssertionError`);
  for (const [command, text, shown, name] of [["bun test", bun, "Received:", (i: number) => `(fail) item ${i} `], ["npx jest", jest, "Received:", (i: number) => `● shop › item ${i}`], ["pytest", py, "E       assert", (i: number) => `test_item_${i} `]] as const) {
    const t = condense(command, text);
    expect([command, t.split(shown).length]).toEqual([command, 3]);
    for (const i of [0, 1, 2, 39]) expect(t).toContain(name(i));
    expect(t).not.toContain("node_modules");
  }
});

test("different causes all stay, and short output is left alone", () => {
  const text = many(30, (i) => `(pass) fine ${i}\nerror: ${String.fromCharCode(97 + (i % 26)).repeat(8 + i)} is broken\n      at a (/p/a.ts:1:1)\n      at b (/p/b.ts:1:1) and some more words to make it long enough to count\n(fail) item ${i}`);
  expect(condense("bun test", text).match(/is broken/g)!.length).toBe(30);
  expect(condense("bun test", "ok 1 - a\nnot ok 2 - b")).toBe("ok 1 - a\nnot ok 2 - b");
  const view = many(200, (i) => `ok ${i} - line`);
  expect(condense("npm test > log; cat log", view)).toBe(view);
  expect(condense("npm test 2>&1 | tail -200", view)).toBe("[200 passing-test lines omitted]");
});

test("what is cut out of the middle is named if it failed", () => {
  const text = many(100, (i) => `(fail) item ${i}\n${"x".repeat(80)}`), t = shorten(text, 4000);
  expect(t.length).toBeLessThan(4800);
  expect(t).toMatch(/left out, with these failures in it: (?:x*; )?\(fail\) item \d+; \(fail\) item \d+/);
  expect(t).toMatch(/and \d+ more\]/);
  expect(shorten("abc", 10)).toBe("abc");
  expect(shorten("y".repeat(9000), 4000)).toContain("chars omitted");
});
