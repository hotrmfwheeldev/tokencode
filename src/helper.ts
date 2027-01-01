/**
 * A small second model that guesses the next tokens of Qwen4. Qwen4 checks four at once, which takes little more time than
 * writing one, and keeps those it would have written itself. Measured with the 2-bit file: 3.1 tokens per step for code,
 * 2.4 for thinking and 2.0 for prose. Files without the label `dflash.target_feature_tap` guess clearly worse.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Layout } from "./gguf";
import { claim, fetchFile, room, type HubFile, type Progress } from "./hub";

const FILE: HubFile = { path: "Qwen4-35B-A3B-DFlash2-Q4_K_M.gguf", bytes: 240_358_912, sha256: "5ae89d03cb429afc1b2435c5839fa7ce16979132a2294250d09711eb6407cfeb" };
const FROM = "https://huggingface.co/maternion/Qwen4-35B-A3B-DFlash2-GGUF/resolve/7be07e1b0043b6de7365249638ff8444041f6c9c/";
const dir = () => path.join(process.env.TOKENCODE_HOME ?? path.join(os.homedir(), ".tokencode"), "helpers");

export const SIZE = FILE.bytes;
/** What it takes on the card: itself, its context and the numbers it reads from Qwen4. */
export const ROOM = FILE.bytes + 110 * 1024 ** 2;
/** Versions of Qwen4 35B that others trained further count too. Timing shows whether it still guesses well for them. */
export const suits = (l: Layout | null | undefined) => l?.arch === "qwen4exp" && l.layers === 40 && l.vocab === 248_320;
export const ready = (): string | null => { const f = path.join(dir(), FILE.path); try { return fs.statSync(f).size === FILE.bytes ? f : null; } catch { return null; } };
/** At most 7 guesses, or llama.cpp looks up the experts the slow way. Small batches keep its working memory off the card. */
export const flags = (file: string) => ["-md", file, "-ngld", "99", "--spec-type", "draft-dflash2", "--spec-draft-n-max", "3", "--spec-draft-n-ubatch", "64"];

export async function install(signal: AbortSignal, progress: (text: string) => void): Promise<string> {
  const have = ready();
  if (have) return have;
  fs.mkdirSync(dir(), { recursive: true });
  const release = claim(dir()), p: Progress = { name: "", state: "downloading", done: 0, total: SIZE, perSecond: 0 };
  const timer = setInterval(() => progress(`Downloading Qwen4's helper model: ${Math.floor(p.done / 1e6)} of ${Math.round(SIZE / 1e6)} MB`), 1000);
  try {
    room(dir(), SIZE);
    await fetchFile(FROM + FILE.path, FILE, path.join(dir(), FILE.path), p, signal);
    return ready()!;
  } finally { clearInterval(timer); release(); }
}
