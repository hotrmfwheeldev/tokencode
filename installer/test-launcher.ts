// Run on Windows before a release: start files as people write them. A copy of Bun called llama-server.exe stands in for the engine.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode own ")), deep = path.join(dir, "models & more", "qwen4");
process.env.TOKENCODE_HOME = path.join(dir, "home");
const { loadConfig } = await import("../src/config"), { choices, selectModel } = await import("../src/engines");
const { addLauncher, launcherFor, servers } = await import("../src/launchers"), { active, stopServer } = await import("../src/launcher");
const check = (ok: unknown, what: string) => { if (!ok) throw new Error(`FAILED: ${what}`); console.log("ok:", what); };
fs.mkdirSync(deep, { recursive: true });
fs.copyFileSync(process.execPath, path.join(deep, "llama-server.exe"));
fs.writeFileSync(path.join(deep, "server.ts"), `const a = process.argv, port = Number(a[a.indexOf("--port") + 1]); await Bun.sleep(1500);
Bun.serve({ port, hostname: "127.0.0.1", fetch(r) { const p = new URL(r.url).pathname; return p === "/props" ? Response.json({ default_generation_settings: { n_ctx: 65536 } }) : p === "/health" ? new Response("ok") : Response.json({ data: [{ id: "q-IQ2_XXS.gguf" }] }); } });`);
const cfg = loadConfig(dir, {}).config, up = (port: number) => fetch(`http://127.0.0.1:${port}/health`).then(() => true, () => false);
const run = async (name: string, inner: string, port: number) => {
  fs.writeFileSync(path.join(deep, `${name} Performance.bat`), inner.replaceAll("\n", "\r\n"));
  fs.writeFileSync(path.join(dir, `${name} - Local.bat`), `@call "${path.join(deep, `${name} Performance.bat`)}"`);
  const l = addLauncher(path.join(dir, `${name} - Local.bat`));
  check((await choices(cfg)).some((e) => e.name === l.name && e.models?.[0] === l.label), `${name}: it is in the menu as ${l.name}, ${l.label}`);
  const r = await selectModel(cfg, l.name, l.label, { own: true });
  check(r.context === 65536 && cfg.endpoint.includes(`:${port}/`), `${name}: it runs, and its server is found at port ${port}`);
  await stopServer();
  check(!active() && !(await up(port)) && !servers().size, `${name}: its server is stopped`);
  return l;
};
try {
  const a = await run("Waits", `@echo off\ncd /d "%~dp0"\nset PORT=18941\nllama-server.exe server.ts -m "q-IQ2_XXS.gguf" ^\n  --port %PORT%\npause\n`, 18941);
  check(launcherFor(path.join(deep, "q-IQ2_XXS.gguf")) === a.file, "it is remembered for its model");
  await run("Leaves", `@echo off\ncd /d "%~dp0"\nfor %%p in (18942) do start "engine" /min llama-server.exe server.ts -m q-IQ2_XXS.gguf --port %%p\nexit /b 0\n`, 18942);
  fs.writeFileSync(path.join(deep, "opencode.cmd"), `@echo opened> "%~dp0opened.txt"\r\n`);
  const c = await run("OpenCode", `@echo off\ncd /d "%~dp0"\nstart "engine" /min llama-server.exe server.ts -m q-IQ2_XXS.gguf --port 18943\ncall opencode\n`, 18943);
  check(c.only && !fs.existsSync(path.join(deep, "opened.txt")), "a file that also opens OpenCode: only its engine was started");
} finally { await stopServer(); spawnSync("taskkill", ["/im", "llama-server.exe", "/f"]); }
process.exit(0);
