/**
 * What a model has read of a chat, kept on disk. It is saved when the chat or the model is left, and loaded when the chat
 * is opened again, so that nothing is read twice. Saving and loading took 0.2 s with Qwen4; reading again takes minutes.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { active, onLeave } from "./launcher";

const GiB = 1024 ** 3;
/** Shorter chats are read again quickly. */
const LEAST = 3000;
/** For all chats together. 50,000 tokens of Qwen4 take about 1 GB. */
const MOST = 6 * GiB;
/** Kept free on the disk. */
const SPARE = 15 * GiB;

const dir = () => path.join(process.env.TOKENCODE_HOME ?? path.join(os.homedir(), ".tokencode"), "read");
/** For llama-server: where chats may be saved. It does not start when it cannot find the folder, which on Windows includes any name with letters beyond ASCII. */
export function recallArgs(windows = process.platform === "win32"): string[] {
  if (windows && /[^\x20-\x7e]/.test(dir())) return [];
  try { fs.mkdirSync(dir(), { recursive: true, mode: 0o700 }); } catch { return []; }
  return ["--slot-save-path", dir()];
}

/** The chat that the running engine has read, and how much of it. */
let held: { chat: string; server: unknown; tokens: number; saved: number } | null = null;

/** Saved state only fits the same model file with its context stored the same way. llama.cpp does not check the first. */
function fileFor(chat: string): string | null {
  const command = active()?.command, at = (flag: string) => (Array.isArray(command) ? command[command.lastIndexOf(flag) + 1 || command.length] : undefined);
  if (!/^[a-z0-9-]+$/.test(chat) || !at("--slot-save-path") || !at("-m")) return null;
  try {
    const s = fs.statSync(at("-m")!);
    const key = [at("-m"), s.size, s.mtimeMs, command![0], at("-ctk"), at("-ctv"), at("--mmproj"), at("--override-kv")].join("\n");
    return `${chat}.${createHash("sha256").update(key).digest("hex").slice(0, 12)}.bin`;
  } catch { return null; }
}
async function slot(action: "save" | "restore", filename: string, ms: number): Promise<any> {
  const res = await fetch(new URL(`/slots/0?action=${action}`, active()!.base), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ filename }), signal: AbortSignal.timeout(ms) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** The engine has read this much of this chat, or begins to read it. */
export function hasRead(chat: string, tokens: number): void {
  const server = active()?.child;
  if (!server) return;
  const same = held?.chat === chat && held.server === server ? held : null;
  held = { chat, server, tokens: tokens || same?.tokens || 0, saved: same?.saved ?? 0 };
}

/** Saves what the engine has read, if it is worth it. Never throws: without it, the chat is just read again. */
export async function keep(ms = 20_000): Promise<boolean> {
  const h = held, file = h && h.server === active()?.child ? fileFor(h.chat) : null;
  if (!h || !file || h.tokens < LEAST || Math.abs(h.tokens - h.saved) < 500) return false;
  try {
    const disk = fs.statfsSync(dir());
    if (disk.bavail * disk.bsize < SPARE) return false;
    await slot("save", file, ms);
    h.saved = h.tokens;
    fs.chmodSync(path.join(dir(), file), 0o600);
    tidy(file);
    return true;
  } catch {
    fs.rmSync(path.join(dir(), file), { force: true }); // half a file
    return false;
  }
}

/** Gives the engine back what it had read of this chat. Returns the tokens it does not have to read again. */
export async function recall(chat: string): Promise<number> {
  const server = active()?.child;
  if (!server || (held?.chat === chat && held.server === server)) return 0;
  const file = fileFor(chat);
  if (!file || !fs.existsSync(path.join(dir(), file))) return 0;
  try {
    const tokens = Number((await slot("restore", file, 60_000)).n_restored) || 0;
    const now = new Date();
    fs.utimesSync(path.join(dir(), file), now, now);
    held = { chat, server, tokens, saved: tokens };
    return tokens;
  } catch {
    fs.rmSync(path.join(dir(), file), { force: true }); // from another llama.cpp, or broken
    return 0;
  }
}

/**
 * Lets the engine read something else than this chat, and gives it back what it had read. A long chat that could not be saved would have to be
 * read again, so then nothing is done but `no`.
 */
export async function aside<T>(chat: string, tokens: number, other: () => Promise<T>, no: T, most = 20_000): Promise<T> {
  const run = active(), server = run?.child;
  if (!server) return other(); // started by somebody else, or on another computer, which keep chats in their own way
  hasRead(chat, tokens);
  await keep();
  const h = held as typeof held; // `keep` changes it
  if (tokens > most && !(h && h.saved > tokens - 1000)) return no;
  hasRead("aside", 0);
  try { return await other(); } finally { if (h?.saved) await recall(chat); else held = null; }
}

const names = () => { try { return fs.readdirSync(dir()).filter((n) => n.endsWith(".bin")); } catch { return []; } };
/** A deleted chat leaves nothing behind. */
export function forget(chat: string): void {
  if (held?.chat === chat) held = null;
  for (const n of names()) if (n.startsWith(`${chat}.`)) fs.rmSync(path.join(dir(), n), { force: true });
}
/** The chats used last stay, up to `most` bytes. */
export function tidy(keepName = "", most = MOST): void {
  let sum = 0;
  const all = names().flatMap((n) => { try { const s = fs.statSync(path.join(dir(), n)); return [{ n, size: s.size, at: n === keepName ? Infinity : s.mtimeMs }]; } catch { return []; } });
  for (const f of all.sort((a, b) => b.at - a.at)) if ((sum += f.size) > most && f.n !== keepName) fs.rmSync(path.join(dir(), f.n), { force: true });
}

onLeave(() => keep());
