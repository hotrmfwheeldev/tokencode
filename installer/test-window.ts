// Run on Windows before a release: the native window against a stand-in server. Argument: the window's program.
import { spawn } from "node:child_process";
const exe = process.argv[2]!, got: string[] = [], enc = new TextEncoder(), SAID = "Add a discount to the basket, before tax";
const check = (ok: boolean, what: string) => { if (!ok) throw new Error(`FAILED: ${what}`); console.log("ok:", what); };
let feed: ReadableStreamDefaultController | null = null;
const tell = (type: string, data: object = {}) => feed!.enqueue(enc.encode(`data: ${JSON.stringify({ type, ...data })}\n\n`));
const canned: Record<string, unknown> = {
  "/engines": { engine: "local", model: "Example-35B", context: 98304, list: [{ name: "local", models: ["Example-35B"] }] }, "/files": ["src/basket.js"], "/jobs": [], "/undo": null, "/optimize": null, "/update": null,
  "/chats": { current: "a", root: "C:\\shop", projects: [{ root: "C:\\shop", chats: [{ id: "a", title: "Add a discount" }] }] }, "/screen": { available: false }, "/verify": { command: "", suggestion: "" }, "/boost": null, "/hub/progress": null,
  "/load": { memory: { used: 9e9, total: 17e9 }, graphics: { used: 6e9, total: 8.5e9 } },
};
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(r) {
  const at = new URL(r.url).pathname;
  if (r.headers.get("x-token") !== "abc") return new Response("forbidden", { status: 403 });
  if (at === "/events") return new Response(new ReadableStream({ start(c) { feed = c; tell("hello", { root: "C:\\shop", running: false }); tell("user", { text: SAID }); tell("done"); } }), { headers: { "content-type": "text/event-stream" } });
  if (r.method === "POST") { got.push(`${at} ${await r.text()}`); return Response.json({ ok: true }); }
  return at in canned ? Response.json(canned[at]) : new Response("not found", { status: 404 });
} });
const ps = async (script: string) => {
  const p = Bun.spawn(["powershell.exe", "-NoProfile", "-STA", "-Command", `$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type 'using System; using System.Runtime.InteropServices; public class U { [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr h, int x, int y, int w, int t, bool r); [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, IntPtr l); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l); [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string c, string t); [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out R r); public struct R { public int l, t, r, b; } }'
$p = Get-Process -Id ${win.pid}; $h = $p.MainWindowHandle; function At($x, $y) { [IntPtr](($y -shl 16) -bor $x) }
${script}`], { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  if (await p.exited) throw new Error(`FAILED: ${err}`);
  return out.trim();
};
const shot = (name: string) => `$s = [Windows.Forms.Screen]::PrimaryScreen.Bounds; $b = New-Object Drawing.Bitmap $s.Width, $s.Height; [Drawing.Graphics]::FromImage($b).CopyFromScreen(0, 0, 0, 0, $b.Size); $b.Save("$PWD\\${name}.png")`;
const win = spawn(exe, ["--connect", `http://127.0.0.1:${server.port}/?t=abc`], { stdio: "ignore" });
try {
  for (let i = 0; i < 40 && !feed; i++) await Bun.sleep(250);
  check(!!feed, "the window connects");
  await Bun.sleep(1500);
  check((await ps("$p.MainWindowTitle")) === "tokencode control: shop", "its title names the project");
  // The text starts right of the sidebar (252) in a column of at most 780, and is 36 in and 32 down.
  const copied = await ps(`[void][U]::MoveWindow($h, 0, 0, 1000, 740, $true); [void][U]::SetForegroundWindow($h); Start-Sleep 1
$r = New-Object U+R; [void][U]::GetClientRect($h, [ref]$r); $w = [Math]::Min(780, $r.r - 252 - 56); $x = 252 + [int](($r.r - 252 - $w) / 2) + 36; $y = 102
[void][U]::SendMessage($h, 0x200, [IntPtr]0, (At ($x + 1) $y)); [void][U]::SendMessage($h, 0x201, [IntPtr]1, (At ($x + 1) $y)); [void][U]::SendMessage($h, 0x200, [IntPtr]1, (At ($x + $w - 60) $y)); [void][U]::SendMessage($h, 0x202, [IntPtr]0, (At ($x + $w - 60) $y)); Start-Sleep -m 500
${shot("window-select")}
[Windows.Forms.Clipboard]::Clear(); [Windows.Forms.SendKeys]::SendWait('^c'); Start-Sleep -m 500; [Windows.Forms.Clipboard]::GetText()`);
  check(copied === SAID, `text can be selected and copied: "${copied}"`);
  await ps(`[void][U]::SetForegroundWindow($h); [Windows.Forms.SendKeys]::SendWait('hello there'); Start-Sleep -m 300; [Windows.Forms.SendKeys]::SendWait('{ENTER}'); Start-Sleep 1`);
  const sent = got.filter((g) => g.startsWith("/send ")).map((g) => JSON.parse(g.slice(6)));
  check(sent.length === 1 && sent[0].text === "hello there" && !sent[0].images.length && sent[0].persistent === false, `typing and Enter send a message: ${JSON.stringify(sent)}`);

  // What a reply costs: 600 pieces of text at 60 a second, as from a quick model
  const use = async () => (await ps('"$($p.TotalProcessorTime.TotalMilliseconds) $([int]($p.PrivateMemorySize64 / 1MB))"')).split(" ").map(Number) as [number, number];
  const [before] = await use();
  tell("user", { text: "Show me" });
  const reply = "Here is **what** changed in `basket.js`, and why it matters.\n\n```js\nfunction total(rate = 0) {\n  return sum * (1 + rate); // after tax\n}\n```\n\n- first point\n- second point\n\n".repeat(15).match(/[\s\S]{1,4}/g)!.slice(0, 600);
  for (const [i, text] of reply.entries()) { tell("text", { text }); if (i % 6 === 5) await Bun.sleep(100); }
  await ps(shot("window"));
  tell("stats", { tokensPerSec: 60, contextTokens: 9000 }); tell("done");
  await Bun.sleep(1000);
  const [after, memory] = await use();
  console.log(`ok: a reply of 600 tokens in 10 seconds took ${Math.round(after - before)} ms of processor time; the window uses ${memory} MB`);
  check(memory < 100, "it is lighter than the window with web parts was (100 MB)");
  const [idle] = await use(); await Bun.sleep(5000); const [later] = await use();
  console.log(`ok: doing nothing for 5 seconds took ${Math.round(later - idle)} ms`);

  // "Add project" is the last button of the sidebar here. Windows' own dialog comes up at once, and its choice is sent.
  const chosen = "C:\\tokencode-new";
  const took = Number(await ps(`[void](New-Item -ItemType Directory '${chosen}' -Force); [void][U]::SetForegroundWindow($h); $r = New-Object U+R; [void][U]::GetClientRect($h, [ref]$r); $at = At 120 ($r.b - 25)
[void][U]::PostMessage($h, 0x200, [IntPtr]0, $at); [void][U]::PostMessage($h, 0x201, [IntPtr]1, $at); [void][U]::PostMessage($h, 0x202, [IntPtr]0, $at)
$t = [Diagnostics.Stopwatch]::StartNew(); function Dialog { [U]::FindWindow('#32770', 'Choose the project folder') }
while ($t.ElapsedMilliseconds -lt 15000 -and (Dialog) -eq [IntPtr]::Zero) { Start-Sleep -m 20 }
$ms = $t.ElapsedMilliseconds; Start-Sleep 2; ${shot("window-folder")}
[void][U]::SetForegroundWindow((Dialog)); [Windows.Forms.SendKeys]::SendWait('${chosen}'); Start-Sleep -m 700
for ($i = 0; $i -lt 3 -and (Dialog) -ne [IntPtr]::Zero; $i++) { [Windows.Forms.SendKeys]::SendWait('{ENTER}'); Start-Sleep 1 }
"$ms"`));
  const added = got.filter((g) => g.startsWith("/project/add ")).map((g) => JSON.parse(g.slice(13)).path);
  check(took < 5000 && added.length === 1 && added[0].toLowerCase() === chosen.toLowerCase(), `Add project opens the folder dialog after ${took} ms and sends the choice: ${JSON.stringify(added)}`);

  tell("approval", { id: 7, command: "rm -rf old", reason: "recursive delete" });
  await Bun.sleep(600);
  await ps("[void]$p.CloseMainWindow()"); await Bun.sleep(1500);
  check(win.exitCode !== null, "it closes");
} finally { win.kill(); server.stop(true); }
process.exit(0);
