// Run on Windows: works real programs with screen control, checks what came of it, and says how long each part took.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildHelper, HelperDriver } from "../src/screen/driver";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode screen "));
process.env.TOKENCODE_HOME = dir;
const d = new HelperDriver(await buildHelper());
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const clip = () => spawnSync("powershell", ["-NoProfile", "-Command", "Get-Clipboard -Raw"], { encoding: "utf8" }).stdout.replace(/\r\n/g, "\n").replace(/\n$/, "");
let bad = 0;
const check = (what: string, ok: boolean, more = "") => { console.log(`${ok ? "ok" : "FAILED"}: ${what}${more ? ` (${more})` : ""}`); if (!ok) bad++; };
async function timed<T>(what: string, run: () => Promise<T>): Promise<T | null> {
  const t = performance.now();
  try { const r = await run(); console.log(`${String(Math.round(performance.now() - t)).padStart(6)} ms  ${what}`); return r; }
  catch (e: any) { console.log(`${String(Math.round(performance.now() - t)).padStart(6)} ms  ${what}: FAILED, ${e.message}`); return null; }
}
const look = (args: object = {}) => d.call("look", { image: true, settle: 900, max: 90, ...args });
const names = (r: any) => (r?.elements ?? []).map((e: any) => `[${e.id}] ${e.kind} ${e.name}`).join(" | ").slice(0, 700);

await timed("first look", () => look({ max: 1 }));
await d.call("begin");
await timed("open notepad", () => d.call("open", { app: "notepad" }));
let r: any = await timed("look at notepad", () => look());
console.log(`        ${r?.title} (${r?.app}), ${r?.elements.length} controls, picture ${Math.round((r?.image?.length ?? 0) * 0.75 / 1024)} KB: ${names(r)}`);
const text = "The quick brown fox jumps over the lazy dog, 0123456789 (and back again)! ".repeat(3).trim() + "\nSecond line: \u00e4\u00f6\u00fc \u20ac \"quotes\" <tags>";
await timed(`type ${text.length} letters`, () => d.call("type", { text }));
await timed("ctrl+a, ctrl+c", async () => { await d.call("key", { keys: "ctrl+a" }); await d.call("key", { keys: "ctrl+c" }); });
await sleep(300);
const got = clip();
check("every letter arrived", got === text, got === text ? "" : JSON.stringify(got).slice(0, 300));
await timed("look with no change", () => look());
await timed("look without a picture", () => look({ image: false }));

const page = path.join(dir, "page.html");
fs.writeFileSync(page, `<!doctype html><title>Shop test</title><body style="font:16px sans-serif;height:3000px"><h1>Shop</h1><input id="q" placeholder="Search products" aria-label="Search products"><button onclick="setTimeout(()=>{document.title='Found '+q.value;list.hidden=false},400)">Search</button>
<div id="list" hidden>${Array.from({ length: 30 }, (_, i) => `<p><a href="#p${i}" onclick="document.title='Chose ${i}'">Product ${i}</a></p>`).join("")}</div><button style="position:absolute;top:2600px" onclick="document.title='Bottom reached'">Load more</button>`);
for (const [app, exe] of [["Edge", "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"], ["Firefox", "C:\\Program Files\\Mozilla Firefox\\firefox.exe"]] as const) {
  if (!fs.existsSync(exe)) { console.log(`no ${app} here`); continue; }
  const args = app === "Edge" ? ["--no-first-run", "--no-default-browser-check", `--user-data-dir=${path.join(dir, "edge")}`, "--new-window", `file:///${page.replace(/\\/g, "/").replace(/ /g, "%20")}`] : ["-no-remote", "-profile", (fs.mkdirSync(path.join(dir, "ff")), path.join(dir, "ff")), `file:///${page.replace(/\\/g, "/").replace(/ /g, "%20")}`];
  Bun.spawn([exe, ...args]);
  for (let i = 0; i < 80; i++) { r = await d.call("look", { max: 1 }); if ([r.title, ...r.windows].some((t: string) => t.includes("Shop test"))) break; await sleep(250); }
  await d.call("begin"); await timed(`${app}: to the front`, () => d.call("focus", { window: "Shop test" }));
  r = await timed(`${app}: first look`, () => look());
  console.log(`        ${r?.title}, ${r?.elements.length} controls, ${r?.note ?? "no note"}: ${names(r)}`);
  if (r && !r.elements.some((e: any) => e.name === "Search products")) for (const wait of [300, 1000, 2000]) {
    await sleep(wait); r = await timed(`${app}: look again after ${wait} ms`, () => look()); console.log(`        ${r?.elements.length} controls: ${names(r)}`);
    if (r?.elements.some((e: any) => e.name === "Search products")) break;
  }
  const id = (n: string) => r?.elements.find((e: any) => e.name === n && e.kind !== "Text")?.id;
  const field = id("Search products");
  check(`${app}: lists the field of the page`, !!field);
  if (field) {
    await timed(`${app}: resolve and click the field`, async () => { await d.call("resolve", { id: field }); await d.call("click", { id: field }); });
    await timed(`${app}: resolve and type`, async () => { await d.call("resolve", {}); await d.call("type", { text: "green tea" }); });
    await timed(`${app}: resolve and click Search`, async () => { await d.call("resolve", { id: id("Search") }); await d.call("click", { id: id("Search") }); });
    r = await timed(`${app}: look after it`, () => look());
    await sleep(700); r = await look();
    check(`${app}: the page searched`, String(r.title).includes("Found green tea"), r.title);
    console.log(`        ${r.elements.length} controls, answer of ${JSON.stringify(r.elements).length} letters`);
  }
  fs.writeFileSync(path.join(process.cwd(), `screen-${app}.jpg`), Buffer.from(r?.image ?? "", "base64"));
}
d.close();
console.log(bad ? `${bad} checks failed` : "all checks passed");
process.exit(process.env.ONLY_TIME ? 0 : bad ? 1 : 0);
