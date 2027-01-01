import { defaultShell } from "./shellcmd";
/**
 * tokencode — configuration.
 *
 * Precedence (lowest → highest):
 *   defaults → ~/.config/tokencode/config.json → ./.tokencode.json (workspace root)
 *   → TOKENCODE_* environment variables → CLI overrides.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Config, ThinkTagMode } from "./types";
import { clamp } from "./util";

export const DEFAULT_CONFIG: Config = {
  endpoint: "http://localhost:8080/v1/chat/completions",
  model: "Qwen4-35B-A3B",
  apiKey: "",
  temperature: null, // a low one makes small models repeat themselves; Qwen4 files ask for 1.0
  maxTokens: 16384, // less when the context is small
  maxContextTokens: 16384, // fallback when the server does not say
  autoContext: true,
  compactTrigger: 0.75,
  maxSteps: 24,
  toolConcurrency: 8,
  shellTimeoutMs: 120_000,
  shellOutputCapChars: 16_000,
  readLineCap: 2000,
  searchMaxResults: 60,
  requestTimeoutMs: 300_000,
  maxRetries: 2,
  fallbackToolParse: true,
  sendCachePrompt: true,
  streamOptionsUsage: true,
  approval: "risky",
  looseToolParse: false,
  vision: false,
  seats: { can: 0, on: 1 },
  thinks: null,
  thinking: null,
  verify: "",
  engine: "",
  engines: {},
  thinkTags: "auto",
  shell: defaultShell(),
  modelDirs: [],
  llamaServer: "",
  logDir: null,
  uiVerbose: true,
  autoUpdate: true,
};

const NUMERIC_LIMITS: Partial<Record<keyof Config, [number, number]>> = {
  temperature: [0, 2],
  maxTokens: [128, 65536],
  maxContextTokens: [2048, 2_000_000],
  compactTrigger: [0.5, 0.99],
  maxSteps: [1, 200],
  toolConcurrency: [1, 32],
  shellTimeoutMs: [1000, 600_000],
  shellOutputCapChars: [1000, 100_000],
  readLineCap: [50, 8000],
  searchMaxResults: [5, 500],
  requestTimeoutMs: [5000, 1_800_000],
  maxRetries: [0, 5],
};

/** Known config keys (unknown keys in user files are reported, not applied). */
const KNOWN_KEYS = new Set(Object.keys(DEFAULT_CONFIG));

export interface LoadedConfig {
  config: Config;
  /** Which files were actually merged, in order. */
  sources: string[];
  /** Unknown keys found in user config files. */
  unknownKeys: string[];
}

function readJsonFile(file: string): { value: Record<string, unknown> | null; error?: string } {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return { value: null };
    if (stat.size > 256 * 1024) return { value: null, error: "file too large" };
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { value: parsed as Record<string, unknown> };
    }
    return { value: null, error: "not a JSON object" };
  } catch (err: any) {
    if (err?.code === "ENOENT") return { value: null };
    return { value: null, error: String(err?.message ?? err) };
  }
}

export function userConfigPaths(root: string): { home: string; project: string } {
  return {
    home: path.join(os.homedir(), ".config", "tokencode", "config.json"),
    project: path.join(root, ".tokencode.json"),
  };
}

export function loadConfig(root: string, overrides?: Partial<Config>): LoadedConfig {
  const sources: string[] = [];
  const unknown = new Set<string>();
  const merged: Record<string, unknown> = { ...DEFAULT_CONFIG };

  const { home, project } = userConfigPaths(root);
  for (const file of [home, project]) {
    const { value, error } = readJsonFile(file);
    if (error) {
      // Malformed user config must never be silently ignored.
      process.stderr.write(`tokencode: warning: could not read ${file}: ${error}\n`);
    }
    if (value) {
      sources.push(file);
      for (const [k, v] of Object.entries(value)) {
        if (!KNOWN_KEYS.has(k)) {
          unknown.add(k);
          continue;
        }
        if (file === project && ["endpoint", "apiKey", "shell", "logDir", "approval", "engine", "engines", "llamaServer", "modelDirs", "verify", "autoUpdate"].includes(k)) {
          process.stderr.write(`tokencode: warning: "${k}" is ignored in the project config\n`);
          continue;
        }
        merged[k] = v;
      }
    }
  }

  // Environment variables
  const envMap: Array<[string, keyof Config]> = [
    ["TOKENCODE_ENDPOINT", "endpoint"],
    ["TOKENCODE_MODEL", "model"],
    ["TOKENCODE_API_KEY", "apiKey"],
  ];
  for (const [env, key] of envMap) {
    const v = process.env[env];
    if (v !== undefined && v !== "") {
      merged[key] = v;
    }
  }

  // CLI overrides
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      if (v !== undefined) merged[k] = v;
    }
  }

  // Validate + clamp
  const cfg = merged as unknown as Config;
  // A size the user chose is a ceiling; otherwise detection decides.
  if (merged.maxContextTokens !== DEFAULT_CONFIG.maxContextTokens) cfg.autoContext = false;
  for (const [key, [min, max]] of Object.entries(NUMERIC_LIMITS)) {
    const raw = (cfg as any)[key];
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
      (cfg as any)[key] = (DEFAULT_CONFIG as any)[key];
    } else {
      (cfg as any)[key] = clamp(raw, min!, max!);
    }
  }
  if (typeof cfg.endpoint !== "string" || !/^https?:\/\//.test(cfg.endpoint)) {
    throw new Error(`invalid endpoint: "${cfg.endpoint}" — must be an http(s) URL ending in /v1/chat/completions`);
  }
  if (!cfg.endpoint.endsWith("/chat/completions")) {
    // Be forgiving but honest: warn instead of failing.
    process.stderr.write(`tokencode: warning: endpoint does not end with /chat/completions: ${cfg.endpoint}\n`);
  }
  if (typeof cfg.model !== "string" || cfg.model.trim() === "") cfg.model = DEFAULT_CONFIG.model;
  const think = (cfg as any).thinkTags;
  if (think !== "auto" && think !== "strip" && think !== "keep") {
    cfg.thinkTags = "auto";
  }
  cfg.thinkTags = think as ThinkTagMode;

  return { config: cfg, sources, unknownKeys: [...unknown] };
}

/** The app was called forge. Keep its settings and chats: move each folder once, unless the new one exists. */
export function adoptOldFolders(home = os.homedir()): void {
  for (const [from, to] of [[".forge", ".tokencode"], [".config/forge", ".config/tokencode"]] as const) {
    const old = path.join(home, from), now = path.join(home, to);
    try { if (fs.existsSync(old) && !fs.existsSync(now)) fs.renameSync(old, now); } catch { /* in use: the next start tries again unless the new folder exists by then */ }
  }
}
