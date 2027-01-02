import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { aimed, editFileTool } from "../src/tools/edit";
import { akin, heads, holding, places, projectFiles, resembling, whereIs } from "../src/tools/near";
import { readFileTool } from "../src/tools/read";
import { searchCode } from "../src/tools/search";

function project(files: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode-near-"));
  for (const [f, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), t); }
  return { root, ctx: { root, cfg: { searchMaxResults: 60 }, markRepoDirty() {} } as any, [Symbol.dispose]: () => fs.rmSync(root, { recursive: true, force: true }) };
}
const filler = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `export const filler${from + i} = ${from + i} * 3;`).join("\n");

test("a file that is not there: where it is, or what is like it", () => {
  const files = ["package.json", "src/app.ts", "packages/fin/src/reconcile-invoice.mjs", "packages/tax/src/vat_rounding.mjs", "src/auth/session.ts", "src/cart/index.ts", "lib/date.ts", "web/date.ts"];
  expect(whereIs("src/reconcile-invoice.mjs", files)).toBe(". It is at packages/fin/src/reconcile-invoice.mjs.");
  expect(whereIs("dist/auth/session.js", files)).toBe(". It is at src/auth/session.ts.");
  expect(whereIs("@/cart", files)).toBe(". It is at src/cart/index.ts.");
  expect(whereIs("src/invoiceReconciler.ts", files)).toBe(". Similar: packages/fin/src/reconcile-invoice.mjs.");
  expect(whereIs("src/tax/vatRounding.ts", files)).toBe(". Similar: packages/tax/src/vat_rounding.mjs.");
  expect(whereIs("web/utils/date.js", files)).toBe(". Files with that name: web/date.ts, lib/date.ts.");
  expect(whereIs("src/auth/zebra.ts", files)).toBe(". src/auth has: session.ts.");
  expect(whereIs("zebra.ts", files)).toContain(". The project has: package.json, src/, packages/");
  expect(whereIs("zebra.ts", [])).toBe("");
});

test("lines that are only remembered roughly are found by their words", () => {
  const real = "export function quoteShipment(ctx, order) {\n  const rate = ctx.rates.get(order.zone);\n  const fuel = rate * ctx.fuelSurcharge;\n  return roundCents(rate + fuel);\n}", text = `${filler(60)}\n${real}\n${filler(60, 60)}`;
  const old = "function quoteShipment(context, order) {\n    let rate = context.rates.get(order.zone)\n    let fuel = rate * context.fuelSurcharge\n    return roundCents(rate + fuel)\n}";
  expect(aimed(text, old)).toContain(real);
  expect(aimed(text, "class Zebra {\n  stripes() { return paint(black, white); }\n}")).toBe("");
  // two that fit as well: nobody knows which
  expect(resembling(`${text}\n${real}`, old)).toBe(null);
  expect(aimed(`${text}\n`, real.replace("rate + fuel", "rate - fuel"))).toContain("rate + fuel"); // the lines as they are
});

test("several places are shown with the function around them, each unique", async () => {
  const body = "  const fee = 0;\n  log(fee);\n  return fee;\n", text = `export function first(a) {\n${body}}\n\nclass Shop {\n  async second(b) {\n  ${body.replaceAll("\n  ", "\n    ")}  }\n}\n\nconst third = (c) => {\n${body}};\n`;
  const t = places(text, "return fee;");
  expect(t).toContain("1. line 4, in `export function first(a)`");
  expect(t).toContain("2. line 11, in `async second(b)`");
  expect(t).toContain("3. line 18, in `const third = (c) =>`");
  for (const own of t.split(/\n\d\. line [^\n]*\n/).slice(1)) { expect(own).toContain("return fee;"); expect(text.split(own).length).toBe(2); }
  expect(places("x\n".repeat(40), "x")).toBe(""); // too many, or nothing tells them apart
  expect(places("x\n".repeat(4), "x")).toBe("");
  using p = project({ "a.js": text });
  const r = await editFileTool.run({ path: "a.js", old_string: "return fee;", new_string: "return 1;" }, p.ctx);
  expect(r.ok).toBe(false);
  expect(r.output).toContain("async second(b)");
});

test("the tools say where things are", async () => {
  using p = project({ "src/money.ts": `${filler(90)}\nexport function roundCents(n: number) {\n  return Math.round(n * 100) / 100;\n}\n`, "src/cart.ts": "export const total = (a, b) => a + b;\n", "node_modules/x/money.ts": "1;", "big.ts": filler(200) });
  expect(await projectFiles(p.root)).toEqual(expect.arrayContaining(["src/money.ts", "src/cart.ts", "big.ts"]));
  expect((await projectFiles(p.root)).length).toBe(3);
  expect((await readFileTool.run({ path: "lib/money.js" }, p.ctx)).output).toContain("It is at src/money.ts.");
  const edit = async (args: object) => (await editFileTool.run(args, p.ctx)).output;
  expect(await edit({ path: "lib/money.js", old_string: "a", new_string: "b" })).toContain("It is at src/money.ts.");
  expect(await edit({ path: "big.ts", old_string: "  return Math.round(n * 100) / 100;", new_string: "  return 1;" })).toContain("Those lines are in src/money.ts");
  expect(await holding(p.root, "}", await projectFiles(p.root), "")).toEqual([]);
  for (const forceFallback of [false, true]) {
    const find = async (o: object) => (await searchCode({ forceFallback, ...o } as any, p.ctx));
    expect((await find({ pattern: "roundToCents" })).output).toContain("src/money.ts:91: export function roundCents(n: number)");
    expect((await find({ pattern: "roundCents", path: "src/cart.ts" })).output).toMatch(/^no matches in src\/cart.ts, but elsewhere:\nsrc\/money.ts:91:/);
    expect((await find({ pattern: "zebra" })).output).toBe("no matches");
    const plain = await find({ pattern: "roundCents(" });
    expect(plain.ok).toBe(true);
    expect(plain.output).toContain("src/money.ts:91:");
  }
  expect(await akin(p.root, "\\bget\\w+", await projectFiles(p.root))).toBe("");
});

test("the function that holds a line, and an `if` is none", () => {
  const code = "import a;\nclass A {\n  one(x) {\n    if (x && (x > 1)) {\n      go();\n    }\n    stop();\n  }\n\n  async two() {\n    b();\n  }\n}\nexport const f = () => {\n  c();\n};\nc();".split("\n");
  expect(heads(code)).toEqual([-1, -1, 2, 2, 2, 2, 2, 2, 2, 9, 9, 9, -1, 13, 13, 13, -1]);
});
