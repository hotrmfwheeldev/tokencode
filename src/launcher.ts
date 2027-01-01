/** Starts and stops model servers from the user's own commands. One at a time: a small machine holds one model. */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isWindows, killTree, shellArgs } from "./shellcmd";

export interface Running { key: string; engine: string; profile: string; base: string; child: ChildProcess; log: string }
let running: Running | null = null;
let hooked = false;

export const active = () => (running && running.child.exitCode === null && running.child.signalCode === null ? running : null);

export async function stopServer(): Promise<void> {
  const r = running;
  running = null;
  if (!r) return;
  const gone = () => r.child.exitCode !== null || r.child.signalCode !== null;
  killTree(r.child, "SIGTERM");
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
  engine: string; profile: string; base: string; command: string | string[]; apiKey?: string;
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
  const opts = { detached: !isWindows, stdio: ["ignore", fd, fd] as ["ignore", number, number], windowsHide: true };
  let child: ChildProcess;
  if (Array.isArray(o.command)) child = spawn(o.command[0]!, o.command.slice(1), opts);
  else {
    const shell = isWindows ? (process.env.ComSpec ?? "cmd.exe") : "/bin/sh";
    const sh = shellArgs(shell, o.command);
    child = spawn(shell, sh.args, { ...opts, windowsVerbatimArguments: sh.verbatim });
  }
  let spawnError = "";
  child.on("error", (e) => (spawnError = e.message));
  fs.closeSync(fd);
  running = { key, engine: o.engine, profile: o.profile, base: o.base, child, log };
  if (!hooked) {
    hooked = true;
    process.on("exit", () => running && killTree(running.child, "SIGTERM"));
    process.on("SIGHUP", () => process.exit(129));
    process.on("SIGTERM", () => process.exit(143));
  }
  const tail = () => fs.readFileSync(log, "utf8").trim().split("\n").slice(-6).join("\n");
  const started = Date.now();
  let told = 0;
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
    if ((await probe(o.base, o.apiKey)) === "ready") return;
    const secs = Math.round((Date.now() - started) / 1000);
    if (Date.now() - started > (o.timeoutMs ?? 900_000)) await fail(`not ready after ${secs}s`);
    if (secs >= told + 15) o.status?.(`Still loading ${o.profile} (${(told = secs)}s)…`);
    await Bun.sleep(500);
  }
}
