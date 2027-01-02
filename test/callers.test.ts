import { expect, test } from "bun:test";
import { functionsOf, usersOf } from "../src/callers";

const money = "export function formatMoney(cents, currency = \"EUR\") {\n  return `${cents}`;\n}\nexport const sum = (list) => ({ total: list.length, tax: 1 });\nconst own = 1;\n";
const files: Record<string, string> = {
  "src/money.js": money,
  "src/index.js": 'export { formatMoney } from "./money.js";\nexport * from "./other.js";\n',
  "src/invoice.js": 'import { formatMoney, sum } from "./money.js";\n// formatMoney is nice\nexport const line = (i) => formatMoney(i.cents, "EUR");\nconst { total, tax } = sum([]);\n',
  "src/cli.js": 'import {\n  formatMoney as show,\n} from "./index.js";\nconsole.log(show(5));\n',
  "src/all.js": 'import * as money from "./money.js";\nmoney.formatMoney(1);\n',
  "src/else.js": "const formatMoney = 1;\nconsole.log(formatMoney);\n",
  "README.md": "formatMoney(1)",
};
const say = (now: string, more: string[] = [], path = "src/money.js", before = files[path]!) => usersOf([{ path, before, now }, ...more.map((p) => ({ path: p, before: files[p]!, now: files[p]! }))], Object.keys(files), (f) => files[f]!);

test("another way to call a function: every place that still uses the old one", () => {
  const t = say(money.replace('(cents, currency = "EUR")', '({ cents, currency = "EUR" })'));
  expect(t).toStartWith("`formatMoney` is called differently now, but these places still use it as before:\n");
  expect(t).toContain('src/invoice.js:3: export const line = (i) => formatMoney(i.cents, "EUR");');
  expect(t).toContain("src/cli.js:4: console.log(show(5));");
  expect(t).toContain("src/all.js:2: money.formatMoney(1);");
  expect(t.split("\n").length).toBe(4);
  // files of the same step were changed with it in mind
  expect(say(money.replace("(cents,", "({ cents }, x,"), ["src/invoice.js", "src/all.js"]).split("\n").length).toBe(2);
});

test("nothing is said when everybody can go on as before", () => {
  for (const now of [money, money.replace('currency = "EUR"', 'currency = "EUR", places = 2'), money.replace("(cents,", "(amount,"), money.replace("`${cents}`", "String(cents)"), `${money}export const more = (a) => a;\n`, money.replace("tax: 1", "tax: 1, net: 2"), money.replace("const own = 1;", "")]) expect(say(now)).toBe("");
  expect(say("", [], "README.md")).toBe("");
});

test("async, gone, and a field less", () => {
  expect(say(money.replace("export function", "export async function"))).toContain("called differently");
  expect(say(money.replaceAll("formatMoney", "showMoney"))).toContain("`formatMoney` is gone from src/money.js");
  const t = say(money.replace(", tax: 1", ""));
  expect(t).toBe("`sum` no longer returns `tax`, but these places still use it as before:\nsrc/invoice.js:4: const { total, tax } = sum([]);");
  expect(say(money.replace("{ total: list.length, tax: 1 }", "{ ...list }"))).toBe(""); // nobody can say
});

test("only who really uses it: own functions of that name, comments, texts and keys do not count", () => {
  const before = "export function load(name) {\n  return name;\n}\nexport default load;\n", js: Record<string, string> = {
    "lib/index.js": before, "own.js": 'import { save } from "./lib";\nexport function load() { return save(); }\nload();\n', "other.js": 'import { load } from "./else/index.js";\nload(1);\n', "else/index.js": "export const load = () => 1;\n",
    "main.js": 'import read from "./lib";\nconst a = { read: 1 }; // read it\nlog("read me", a.read);\nread(1);\n', "late.js": 'const { load: fetchIt } = await import("./lib/index.js");\nfetchIt(2);\n', "old.cjs": 'const lib = require("./lib");\nlib.load(3);\n[...lib.load(4)];\n',
    "pass.js": 'export { default as open } from "./lib";\nexport * as lib from "./else/index.js";\n', "far/away.js": 'import {\n  open,\n} from "../pass.js";\nopen(5);\n',
  }, t = usersOf([{ path: "lib/index.js", before, now: before.replace("(name)", "({ name })") }], Object.keys(js), (f) => js[f]!);
  expect(t.split("\n").slice(1).sort()).toEqual(["far/away.js:4: open(5);", "late.js:2: fetchIt(2);", "main.js:4: read(1);", "old.cjs:2: lib.load(3);", "old.cjs:3: [...lib.load(4)];"]);
  const go: Record<string, string> = { "shop/a.go": "package shop\n\nfunc Price(n int) int {\n\treturn n\n}\n", "shop/b.go": "package shop\n\nvar x = Price(1)\n", "main.go": 'package main\n\nimport "x/shop"\n\nvar y = shop.Price(2)\n', "else/c.go": "package other\n\nvar z = Price(3)\n" };
  expect(usersOf([{ path: "shop/a.go", before: go["shop/a.go"]!, now: go["shop/a.go"]!.replace("n int", "n int, m int") }], Object.keys(go), (f) => go[f]!).split("\n").slice(1)).toEqual(["shop/b.go:3: var x = Price(1)", "main.go:5: var y = shop.Price(2)"]);
});

test("TypeScript: another name is fine, another type is not", () => {
  const before = "export function cut(text: string, most = 5): string {\n  return text;\n}\n", ts: Record<string, string> = { "a.ts": before, "b.ts": 'import { cut } from "./a";\ncut("x");\n' }, ask = (now: string) => usersOf([{ path: "a.ts", before, now }], Object.keys(ts), (f) => ts[f]!);
  expect(ask(before.replace("text: string,", "words: string,"))).toBe("");
  expect(ask(before.replace("text: string,", "text: string[],"))).toContain('b.ts:2: cut("x");');
});

test("Python, and odd code", () => {
  const before = "def area(w, h):\n    return w * h\n", py: Record<string, string> = { "shop/geo.py": before, "shop/main.py": "from .geo import area\nprint(area(1, 2))\n" }, ask = (now: string) => usersOf([{ path: "shop/geo.py", before, now }], Object.keys(py), (f) => py[f]!);
  expect(ask("def area(size):\n    return size[0] * size[1]\n")).toContain("shop/main.py:2: print(area(1, 2))");
  expect(ask("def area(width, h):\n    return width * h\n")).toContain("called differently"); // it can be called by name
  expect(ask("def area(w, h, unit='m'):\n    return w * h\n")).toBe("");
  expect([...functionsOf("a.ts", "export function f<T>(a: T, b?: () => void): { x: number } {\n  return { x: 1 };\n}\nexport const g = async (x = ')', /* , */ y) => 1;\nconst h = (1 + 2) * 3;\nexport function broken(a, ").entries()].map(([n, f]) => [n, f.params, f.later, f.keys && [...f.keys]])).toEqual([["f", ["a: T", "b?: () => void"], false, ["x"]], ["g", ["x = ')'", "y"], true, []]]);
});
