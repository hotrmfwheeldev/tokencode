import { expect, test } from "bun:test";
import { affected, unrun } from "../src/tests";
import { Shown, unseen } from "../src/unseen";

const fill = (n: number) => Array.from({ length: n }, (_, i) => `    const step${i} = prepare(${i}, "${"x".repeat(i % 7)}");`).join("\n");
const store = `export class Store {
  constructor() {
    this.items = new Map();
    this.size = 0;
  }
  put(key, value) {
    this.items.set(key, value);
    this.size++;
  }
  get(key) {
    return this.items.get(key);
  }
  work() {
${fill(20)}
    return step1;
  }
  reset() {
    this.items.clear();
    this.size = 0;
  }
  snapshot() {
    return { items: [...this.items], size: this.size };
  }
  name() {
    return this.label;
  }
}
`;
const seen = (n: number) => { const s = new Shown(); s.add(store.split("\n").slice(0, n).map((l, i) => `${i + 1} | ${l}`).join("\n")); return s; };

test("a new field: methods further down that the model has not seen", () => {
  const now = store.replace("    this.size++;", "    this.size++;\n    this.bytes += value.length;"), t = unseen("src/store.js", store, now, seen(14));
  const at = (x: string) => now.split("\n").findIndex((l) => l.startsWith(`  ${x}()`)) + 1;
  expect(t).toBe(`You changed what is kept in \`bytes\` of src/store.js. These places use it, or what is kept beside it, too, and you have not seen them yet:
line ${at("reset")}, \`reset()\`: \`items\`, \`size\`
Read them and change what no longer fits.`);
  expect(unseen("src/store.js", store, now, seen(99))).toBe(""); // seen all of it
  expect(unseen("notes.md", store, now, seen(14))).toBe("");
});

test("a method that looks like the constructor still counts as not seen", () => {
  const same = store.replace("    this.items.clear();", "    this.items = new Map();"), some = new Shown();
  some.add(same.split("\n").slice(0, 14).join("\n"));
  expect(unseen("src/store.js", same, same.replace("    this.size++;", "    this.size += 2;"), some)).toContain("`reset()`: `size`");
});

test("a field that is kept in another way: everybody who uses it", () => {
  const now = store.replace("this.items.set(key, value)", "this.items.set(key, { value })"), t = unseen("src/store.js", store, now, seen(14));
  expect(t).toContain("`reset()`: `items`\n");
  expect(t).toContain("`snapshot()`: `items`\n");
  expect(t).not.toContain("name()");
  expect(unseen("src/store.js", store, store.replace("return this.items.get(key);", "return this.items.get(String(key));"), seen(14))).toBe(""); // it only reads
  expect(unseen("src/store.js", store, store.replace("  get(key) {", "  // what this.items = means\n  get(key) {"), seen(14))).toBe("");
});

test("Python, and a function called further down in the same file", () => {
  const py = `class Box:\n    def put(self, x):\n        self.all.append(x)\n\n    def work(self):\n${fill(16).replace(/const |;/g, "")}\n\n    def clear(self):\n        self.all = []\n`, some = new Shown();
  some.add(py.split("\n").slice(0, 5).join("\n"));
  expect(unseen("box.py", py, py.replace("append(x)", "append((x, 1))"), some)).toContain("`def clear(self)`: `all`");
  const js = `export function area(w, h) {\n  return w * h;\n}\n${fill(16).replace(/^ +/gm, "")}\nexport const big = area(3, 4);\n`, top = new Shown();
  top.add(js.slice(0, 50));
  expect(unseen("geo.js", js, js.replace("(w, h)", "({ w, h })"), top)).toContain("geo.js still uses it as before in lines you have not seen:\n20: export const big = area(3, 4);");
});

const files: Record<string, string> = {
  "src/money.js": "export const f = 1;", "src/index.js": 'export * from "./money.js";', "src/cart.js": 'import { f } from "./index";', "src/else.js": "export const e = 1;",
  "test/money.test.js": 'import { f } from "../src/money.js";\ntest("a", () => {});', "test/cart.test.js": 'import { c } from "../src/cart.js";\nit("b", () => {});', "test/else.test.js": 'import "../src/else.js";\ntest("c", () => {});', "test/helper.js": 'import "../src/money.js";', "test/all.js": 'import "./cart.test.js";',
  "shop/geo.py": "def area(): pass", "shop/__init__.py": "", "tests/test_geo.py": "from shop.geo import area\ndef test_area():\n    assert area()", "tests/test_mod.py": "from shop import geo\ndef test_mod():\n    pass",
  "go/a.go": "package a", "go/a_test.go": "package a\nfunc TestA(t *testing.T) {}",
}, read = (f: string) => files[f] ?? "", all = Object.keys(files);

test("which tests use a file, also through others", () => {
  expect(affected(["src/money.js"], all, read)).toEqual(["test/cart.test.js", "test/money.test.js"]);
  expect(affected(["src/else.js"], all, read)).toEqual(["test/else.test.js"]);
  expect(affected(["shop/geo.py"], all, read)).toEqual(["tests/test_geo.py", "tests/test_mod.py"]);
  expect(affected(["go/a.go"], all, read)).toEqual(["go/a_test.go"]);
});

test("only the tests that no command ran are named, with a command for them", () => {
  const ask = (...commands: string[]) => unrun(["src/money.js"], commands, all, read);
  expect(ask("node --test test/money.test.js")).toEqual({ tests: ["test/cart.test.js"], command: "node --test test/cart.test.js" });
  expect(ask("npm test -- --bail .\\test\\money.test.js")).toEqual({ tests: ["test/cart.test.js"], command: "npm test -- --bail test/cart.test.js" });
  for (const fine of ["npm test", "node --test", "node --test test/", "bun test ./test", "node test/all.js", "npx vitest run test/*.test.js", "node --test test/money.test.js test/cart.test.js", "pytest -q", "npm run test:unit"]) expect([fine, ask(fine)]).toEqual([fine, null]);
  expect(ask("node --test test/money.test.js", "node --test test/cart.test.js")).toBe(null);
  expect(ask("npx tsc --noEmit")).toEqual({ tests: ["test/cart.test.js", "test/money.test.js"], command: "" });
  expect(ask("npx tsc --noEmit", "npm test")).toBe(null);
  expect(ask()).toBe(null);
  expect(unrun(["shop/geo.py"], ["pytest tests/test_geo.py::test_area -q"], all, read)).toEqual({ tests: ["tests/test_mod.py"], command: "pytest tests/test_mod.py -q" });
  expect(unrun(["src/else.js"], ["node --test test/else.test.js"], all, read)).toBe(null);
});
