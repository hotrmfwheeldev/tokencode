// Run on Windows: works real programs with screen control, checks what came of it, and says how long each part took.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ScreenControl, type Step } from "../src/screen";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode screen "));
process.env.TOKENCODE_HOME = dir;
const tools: Record<string, any> = {}, asked: string[] = [];
const ctx: any = { cfg: { endpoint: "http://127.0.0.1:1/v1", vision: true, approval: "risky" }, signal: new AbortController().signal, approve: async (c: string) => (asked.push(c), true) };
const screen = new ScreenControl({ add: (t: any) => (tools[t.name] = t), remove: (n: string) => delete tools[n] } as any, ctx.cfg);
let bad = 0;
const check = (what: string, ok: boolean, more = "") => { console.log(`${ok ? "ok" : "FAILED"}: ${what}${ok ? "" : `\n${more}`}`); if (!ok) bad++; };
const reg = (key: string, name: string, type: string, value: string) => spawnSync("reg", ["add", key, "/v", name, "/t", type, "/d", value, "/f"]);
async function go(what: string, tool: string, args: object) {
  const t = performance.now(), r = await tools[tool].run(args, ctx);
  console.log(`${String(Math.round(performance.now() - t)).padStart(6)} ms  ${what}: ${r.output.length} letters${r.meta?.screen ? `, picture ${Math.round((r.meta.screen.length * 0.75) / 1024)} KB` : ""}${r.ok ? "" : ", FAILED"}`);
  return r as { ok: boolean; output: string; meta?: { screen?: string } };
}
const act = (what: string, steps: Step[]) => go(what, "screen_do", { steps });

// no welcome pages on this machine
for (const [k, n, t, v] of [["Microsoft\\Edge", "HideFirstRunExperience", "REG_DWORD", "1"], ["Mozilla\\Firefox", "OverrideFirstRunPage", "REG_SZ", ""], ["Mozilla\\Firefox", "SkipTermsOfUse", "REG_DWORD", "1"], ["Mozilla\\Firefox", "DontCheckDefaultBrowser", "REG_DWORD", "1"], ["Mozilla\\Firefox", "DisableTelemetry", "REG_DWORD", "1"]] as const) reg(`HKLM\\SOFTWARE\\Policies\\${k}`, n, t, v);
let pressed = "";
const shop = `<!doctype html><title>Shop test</title><body style="font:16px sans-serif;height:3000px"><h1>Shop</h1><input id="q" value="old words" aria-label="Search products"><button onclick="setTimeout(()=>{document.title='Found '+q.value;list.hidden=false},700)">Search</button>
<label><input type="checkbox" checked>In stock</label><input type="password" aria-label="Secret" value="hunter2"><div id="list" hidden>${Array.from({ length: 30 }, (_, i) => `<p><a href="#p${i}" onclick="fetch('/did?chose ${i} '+q.value)">Product ${i}</a></p>`).join("")}</div><button style="position:absolute;top:2600px" onclick="fetch('/did?bottom')">Load more</button>`;
const site = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
  const u = new URL(req.url);
  if (u.pathname === "/did") return void (pressed += `${decodeURIComponent(u.search.slice(1))};`), new Response("ok");
  if (u.pathname === "/own") return new Response(`<!doctype html><title>tokencode control: test</title><button onclick="fetch('/did?allowed')">Allow it</button>`, { headers: { "content-type": "text/html" } });
  await Bun.sleep(1200); // a site that takes a moment
  return new Response(shop, { headers: { "content-type": "text/html" } });
} });

let t = performance.now();
await screen.enable();
console.log(`${String(Math.round(performance.now() - t)).padStart(6)} ms  turned on, with building the helper`);
const text = "The quick brown fox jumps over the lazy dog, 0123456789 (and back again)! ".repeat(6).trim() + "\nSecond line: \u00e4\u00f6\u00fc \u20ac \"quotes\" <tags> \ud83d\ude00";
let r = await act(`open notepad, type ${text.length} letters, copy them`, [{ do: "open", app: "notepad" }, { do: "type", text }, { do: "key", keys: "ctrl+a" }, { do: "key", keys: "ctrl+c" }]);
const got = spawnSync("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Clipboard -Raw"], { encoding: "utf8" }).stdout.replace(/\r\n/g, "\n").replace(/\n$/, "");
check("every letter arrived", got === text, JSON.stringify(got));
r = await act("one key", [{ do: "key", keys: "end" }]);
check("only what changed is listed", /controls are as before/.test(r.output), r.output);
r = await go("look", "screen_look", {});
check("a look lists everything and has a picture", /MenuItem "File"/.test(r.output) && !!r.meta?.screen, r.output);

for (const app of ["edge", "firefox"]) {
  pressed = "";
  const url = `http://127.0.0.1:${site.port}/?${app}`;
  r = await act(`${app}: open a page, search, choose, in one call`, [{ do: "open", url, app }, { do: "type", name: "Search products", text: "green tea", clear: true }, { do: "click", name: "Search" }, { do: "click", name: "Product 3" }]);
  check(`${app}: all four steps worked`, r.ok && pressed === "chose 3 green tea;", `${pressed}\n${r.output.slice(0, 2500)}`);
  check(`${app}: shows what is in a field and never a password`, r.output.includes('"Search products" = "green tea"') && !r.output.includes("hunter2"), r.output.slice(0, 2500));
  r = await act(`${app}: a button far down the page`, [{ do: "click", name: "Load more" }]);
  check(`${app}: it was pressed`, pressed.endsWith("bottom;"), `${pressed}\n${r.output.slice(0, 1500)}`);
  r = await act(`${app}: a name that is there many times`, [{ do: "click", name: "Product", ms: 500 }]);
  check(`${app}: says which ones there are`, !r.ok && /controls match "Product": \[\d+\]/.test(r.output), r.output.slice(0, 600));
  r = await act(`${app}: tokencode's own page`, [{ do: "open", url: url.replace("/?", "/own?"), app }, { do: "click", name: "Allow it", ms: 1500 }]);
  check(`${app}: its own page is not touched`, !pressed.includes("allowed"), r.output.slice(0, 600));
  r = await go(`${app}: look`, "screen_look", {});
  if (r.meta?.screen) fs.writeFileSync(`screen-${app}.jpg`, Buffer.from(r.meta.screen.split(",")[1]!, "base64"));
  spawnSync("taskkill", ["/f", "/im", app === "edge" ? "msedge.exe" : "firefox.exe"]);
}
console.log(asked.length ? `asked about: ${asked.join(" / ")}` : "nothing was asked");
screen.disable(); site.stop(true);
console.log(bad ? `${bad} checks failed` : "all checks passed");
process.exit(bad ? 1 : 0);
