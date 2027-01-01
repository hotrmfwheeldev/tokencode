/** Starts and stops model servers from the user's own commands. One at a time: a small machine holds one model. */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isWindows, killTree, shellArgs } from "./shellcmd";

export interface Running { key: string; engine: string; profile: string; base: string; child: ChildProcess; log: string; command: string | string[]; /** the command ended, but the server it started carries on */ left?: { pid?: number } }
let running: Running | null = null;
let hooked = false;
let leave: (() => Promise<unknown>) | null = null;
/** Runs before a server that is still up is stopped. */
export const onLeave = (f: () => Promise<unknown>) => void (leave = f);

const ended = (c: ChildProcess) => c.exitCode !== null || c.signalCode !== null;
export const active = () => (running && (running.left || !ended(running.child)) ? running : null);

/** Who listens on a port (Windows). The port was free before the start command ran, so this is the server it started. */
function listener(base: string): number | undefined {
  if (!isWindows) return undefined; // the process group covers it
  const port = new URL(base).port, out = spawnSync("netstat", ["-ano", "-p", "TCP"], { encoding: "utf8", windowsHide: true }).stdout ?? "";
  for (const l of out.split("\n")) { const w = l.trim().split(/\s+/); if (w[1]?.endsWith(`:${port}`) && w[2]?.endsWith(":0") && Number(w.at(-1)) > 4) return Number(w.at(-1)); }
}

export async function stopServer(): Promise<void> {
  if (active()) await leave?.();
  const r = running;
  running = null;
  if (!r) return;
  const gone = () => ended(r.child);
  killTree(r.child, "SIGTERM");
  if (r.left?.pid) spawnSync("taskkill", ["/pid", String(r.left.pid), "/t", "/f"], { windowsHide: true });
  if (r.left) for (let i = 0; i < 50 && (await probe(r.base)) !== "down"; i++) await Bun.sleep(100);
  for (let i = 0; i < 100 && !gone(); i++) await Bun.sleep(100);
  killTree(r.child, "SIGKILL"); // also reaps anything the command left behind
}

/** "ready" once models are listed and /health (where present) no longer says loading. */
async function probe(base: string, apiKey?: string): Promise<"ready" | "loading" | "down"> {
  const headers: Record<string, string> = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
  try {
    const health = await fetch(new URL("/health", base), { headers, signal: AbortSignal.timeout(1500) });
    if (health.status === 503) return "loading";
    const res = await fetch(`${base}/models`, { headers, signal: AbortSignal.timeout(1500) });
    if (!res.ok) return "loading";
    const body: any = await res.json();
    return body?.data?.length ? "ready" : "loading";
  } catch {
    return "down";
  }
}

export interface StartOptions {
  engine: string; profile: string; base: string; command: string | string[]; apiKey?: string; /** folder to run it in, and more variables */ cwd?: string; env?: Record<string, string>; /** typed into the command, for menus */ keys?: string;
  /** looks for the server when it is not at `base` */ find?: () => { pid: number; base: string } | undefined;
  timeoutMs?: number; signal?: AbortSignal; status?: (text: string) => void;
}

/** Is this model loaded and answering? */
export const serving = async (engine: string, profile: string): Promise<boolean> => {
  const r = active();
  return r?.engine === engine && r.profile === profile && (await probe(r.base)) === "ready";
};

export async function startServer(o: StartOptions): Promise<void> {
  const key = `${o.engine}\n${o.profile}\n${o.command}`;
  if (active()?.key === key && (await probe(o.base, o.apiKey)) === "ready") return;
  await stopServer();
  if ((await probe(o.base, o.apiKey)) !== "down") {
    throw new Error(`a server tokencode did not start is already at ${o.base}. Stop it so your settings can be used.`);
  }
  const dir = path.join(os.homedir(), ".tokencode");
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, `engine-${o.engine.replace(/[^\w-]/g, "_")}.log`);
  const fd = fs.openSync(log, "w", 0o600);
  const opts = { detached: !isWindows, stdio: [o.keys ? "pipe" : "ignore", fd, fd] as ["pipe" | "ignore", number, number], windowsHide: true, ...(o.cwd ? { cwd: o.cwd } : {}), ...(o.env ? { env: { ...process.env, ...o.env } } : {}) };
  let child: ChildProcess;
  if (Array.isArray(o.command)) child = spawn(o.command[0]!, o.command.slice(1), opts);
  else {
    const shell = isWindows ? (process.env.ComSpec ?? "cmd.exe") : "/bin/sh";
    const sh = shellArgs(shell, o.command);
    child = spawn(shell, sh.args, { ...opts, windowsVerbatimArguments: sh.verbatim });
  }
  child.stdin?.on("error", () => {});
  child.stdin?.end(o.keys);
  let spawnError = "";
  child.on("error", (e) => (spawnError = e.message));
  fs.closeSync(fd);
  running = { key, engine: o.engine, profile: o.profile, base: o.base, child, log, command: o.command };
  if (!hooked) {
    hooked = true;
    process.on("exit", () => {
      if (!running) return;
      killTree(running.child, "SIGTERM");
      if (running.left?.pid) spawnSync("taskkill", ["/pid", String(running.left.pid), "/t", "/f"], { windowsHide: true });
    });
    process.on("SIGHUP", () => process.exit(129));
    process.on("SIGTERM", () => process.exit(143));
  }
  const tail = () => fs.readFileSync(log, "utf8").trim().split("\n").slice(-6).join("\n");
  const started = Date.now();
  let told = 0, look = started + 1500;
  o.status?.(`Starting ${o.profile} on ${o.engine}…`);
  for (;;) {
    const fail = async (why: string) => {
      const out = tail();
      await stopServer();
      throw new Error(`${why}${out ? `\nLast lines of ${log}:\n${out}` : ""}`);
    };
    if (spawnError) await fail(`could not run the start command: ${spawnError}`);
    if (o.signal?.aborted) await fail("loading cancelled");
    // A launcher such as `open -a App` may exit 0 while the server carries on.
    if (child.exitCode !== null && child.exitCode !== 0) await fail(`the start command exited with code ${child.exitCode}`);
    if (child.signalCode) await fail(`the start command was killed (${child.signalCode})`);
    let state = await probe(running?.base ?? o.base, o.apiKey);
    if (state === "down" && o.find && Date.now() >= look) {
      const at = o.find();
      look = Date.now() + 3000;
      if (at && running && at.base !== running.base) { running.base = at.base; state = await probe(at.base, o.apiKey); }
    }
    if (ended(child) && state !== "down" && running) running.left ??= { pid: listener(running.base) };
    if (state === "ready") return;
    const secs = Math.round((Date.now() - started) / 1000);
    if (Date.now() - started > (o.timeoutMs ?? 900_000)) await fail(`not ready after ${secs}s`);
    if (secs >= told + 15) o.status?.(`Still loading ${o.profile} (${(told = secs)}s)…`);
    await Bun.sleep(500);
  }
}
