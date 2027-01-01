import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config";
import { choices, selectModel } from "../src/engines";
import { addLauncher, copyRunning, launcherFor, parts, readLauncher, useFor } from "../src/launchers";
import { active, stopServer } from "../src/launcher";

const from = (files: Record<string, string>) => (f: string) => files[f] ?? null;

test("reads a start file with variables, continued lines and quotes", () => {
  const l = readLauncher("D:\\ai\\go.bat", from({ "D:\\ai\\go.bat": `@echo off\r\nset "MODEL=%~dp0models\\Qwen4 35B-IQ2_XXS-00001-of-00002.gguf"\r\nset PORT=9001\r\nrem llama-server --port 1\r\n"%~dp0llama-server.exe" -m "%MODEL%" ^\r\n  --port %PORT% -ngl 99 --api-key=abc -a fast\r\npause\r\n` }));
  expect(l).toMatchObject({ server: true, port: 9001, apiKey: "abc", alias: "fast", label: "Qwen4 35B-IQ2_XXS", model: "D:\\ai\\models\\Qwen4 35B-IQ2_XXS-00001-of-00002.gguf" });
  expect(l.only).toBeUndefined();
});

test("follows a file that only calls another one", () => {
  const files = { "C:\\d\\Local.bat": `@call "C:\\m\\Fast mode.bat"`, "C:\\m\\Fast mode.bat": `cd /d "%~dp0"\nset LLAMA_ARG_THREADS=6\nstart "llama" /min llama\\llama-server.exe -m q.gguf -c 65536\ntimeout /t 5\nopencode\n` };
  const l = readLauncher("C:\\d\\Local.bat", from(files));
  expect(l).toMatchObject({ server: true, port: 8080, model: "C:\\m\\q.gguf", label: "q" });
  expect(l.only).toEqual({ command: ["llama\\llama-server.exe", "-m", "q.gguf", "-c", "65536"], cwd: "C:\\m", env: { LLAMA_ARG_THREADS: "6" } });
  const script = readLauncher("C:\\d\\a.bat", from({ "C:\\d\\a.bat": "powershell -ExecutionPolicy Bypass -File b.ps1", "C:\\d\\b.ps1": `$exe = "C:\\x\\llama-server.exe"\n& $exe @list\n` }));
  expect(script).toMatchObject({ server: true, label: "a", port: 8080 });
  expect(script.only).toBeUndefined();
  expect(readLauncher("C:\\d\\x.bat", from({ "C:\\d\\x.bat": `call x.bat\necho llama-server` })).server).toBe(false); // calls itself, and only talks about it
});

test("a menu gets its default key, and a script that opens OpenCode is not run blindly", () => {
  const files = { "C:\\d\\a.bat": `cd /d "%~dp0"\nchoice /c PSN /n /t 6 /d N /m "Choose: "\nif errorlevel 255 exit /b 1\npowershell.exe -NoProfile -File "%~dp0Start-It.ps1" %opts%\n`, "C:\\d\\Start-It.ps1": "$server = Join-Path $root 'llama-server.exe'\n$p = Start-Process $server -ArgumentList $list\n& $openCode --model x\n$x = Get-Command opencode\n" };
  expect(readLauncher("C:\\d\\a.bat", from(files))).toMatchObject({ server: true, closed: true, keys: "N\r\n" });
  expect(parts(`"C:\\a b\\llama-server.exe" -m "D:\\x y.gguf" --port=90 --kw "{\\"a\\": 1}"`)).toEqual(["C:\\a b\\llama-server.exe", "-m", "D:\\x y.gguf", "--port=90", "--kw", '{"a": 1}']);
});

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode-own-")), old = process.env.TOKENCODE_HOME;
process.env.TOKENCODE_HOME = path.join(dir, "home");
afterAll(async () => { await stopServer(); if (old === undefined) delete process.env.TOKENCODE_HOME; else process.env.TOKENCODE_HOME = old; });

test.skipIf(process.platform === "win32")("runs the file as it is, finds its server, and remembers it for the model", async () => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() }), port = probe.port;
  probe.stop(true);
  fs.writeFileSync(path.join(dir, "llama-server"), `#!${process.execPath}
const a = process.argv, port = Number(a[a.indexOf("--port") + 1]);
Bun.serve({ port, fetch(r) { const p = new URL(r.url).pathname; return p === "/props" ? Response.json({ default_generation_settings: { n_ctx: 65536 } }) : Response.json({ data: [{ id: "q.gguf" }] }); } });`, { mode: 0o755 });
  // The port comes from a command, so it cannot be read from the text. The script ends and leaves the server running.
  fs.writeFileSync(path.join(dir, "mine.sh"), `P=$(echo ${port})\n./llama-server -m q.gguf --port $P &\n`);
  const l = addLauncher(path.join(dir, "mine.sh")), cfg = loadConfig(dir, {}).config;
  expect(l).toMatchObject({ name: "mine.sh", label: "q", model: path.join(dir, "q.gguf") });
  expect((await choices(cfg)).find((e) => e.name === "mine.sh")).toMatchObject({ models: ["q"], file: l.file });
  expect(launcherFor(l.model!)).toBeNull();
  expect(await selectModel(cfg, "mine.sh", "q", { own: true })).toEqual({ model: "q.gguf", context: 65536 });
  expect(active()?.engine).toBe("mine.sh");
  expect(cfg.endpoint).toContain(String(port));
  expect(launcherFor(l.model!)).toBe(l.file);
  useFor(l.model!, null);
  expect(launcherFor(l.model!)).toBeNull();
  await stopServer();
  expect(await fetch(`http://127.0.0.1:${port}/`).then(() => "up", () => "down")).toBe("down");
}, 30_000);
test.skipIf(process.platform === "win32")("copies the command of a server that runs, uses it, and can start it again", async () => {
  const free = Bun.serve({ port: 0, fetch: () => new Response() }), port = free.port!;
  free.stop(true);
  expect(() => copyRunning()).toThrow("No llama.cpp server");
  const own = Bun.spawn([path.join(dir, "llama-server"), "-m", path.join(dir, "q.gguf"), "--port", String(port)]), cfg = loadConfig(dir, {}).config;
  await Bun.sleep(700);
  const l = copyRunning();
  expect(l).toMatchObject({ name: "q (your settings)", port, copied: true });
  await selectModel(cfg, l.name, l.label, { own: true });
  expect(active()).toBeNull(); // the user's server is used, not replaced
  own.kill(); await own.exited;
  expect(await selectModel(cfg, l.name, l.label, { own: true })).toEqual({ model: "q.gguf", context: 65536 });
  expect(active()?.engine).toBe(l.name);
}, 30_000);
test("only start files can be added", () => {
  expect(() => addLauncher("/etc/passwd")).toThrow("bat");
  expect(() => addLauncher(path.join(dir, "none.bat"))).toThrow("no file");
});
