/** Finds GGUF models already on this machine and builds a llama-server command for each. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Layout } from "./gguf";
import { recallArgs } from "./recall";
import type { Level } from "./thinking";
import type { Tuned } from "./tune";

export interface LocalModel { name: string; file: string; bytes: number; mmproj?: string; /** when not llama.cpp */ engine?: string }
export const LOCAL_PORT = 8737; // not 8080, so it never collides with a server you run yourself

const home = os.homedir();
const win = process.platform === "win32";
const appData = process.env.APPDATA ?? path.join(home, "AppData", "Roaming");
const localData = process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");

export function modelDirs(extra: string[] = []): string[] {
  return [
    ...extra,
    ...[".lmstudio/models", ".cache/lm-studio/models", ".cache/huggingface/hub", ".cache/llama.cpp", "models", "Models", "Downloads", "jan/models"].map((d) => path.join(home, d)),
    path.join(localData, "llama.cpp"),
    ...["Atomic Chat", "Atomic-Chat", "Jan"].map((a) => path.join(appData, a, "data", "llamacpp", "models")),
  ];
}

function walk(dir: string, depth: number, visit: (file: string) => void, budget: { n: number }) {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (--budget.n < 0) return;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { if (depth > 0 && e.name !== "node_modules") walk(full, depth - 1, visit, budget); }
    else visit(full);
  }
}

/** Ollama keeps GGUF files as unnamed blobs; its manifests say which is which. */
function ollama(add: (file: string, name: string) => void) {
  const root = process.env.OLLAMA_MODELS ?? path.join(home, ".ollama", "models");
  walk(path.join(root, "manifests"), 5, (file) => {
    try {
      const layer = JSON.parse(fs.readFileSync(file, "utf8")).layers.find((l: any) => l.mediaType === "application/vnd.ollama.image.model");
      add(path.join(root, "blobs", String(layer.digest).replace(":", "-")), `${path.basename(path.dirname(file))}-${path.basename(file)}`);
    } catch { /* not a manifest */ }
  }, { n: 5000 });
}

export function findModels(extra: string[] = [], dirs = modelDirs(extra)): LocalModel[] {
  const found = new Map<string, LocalModel>();
  const projectors = new Map<string, string>();
  const add = (file: string, label: string, minBytes = 50_000_000) => {
    try {
      const real = fs.realpathSync(file);
      let bytes = fs.statSync(real).size;
      if (bytes < minBytes || [...found.values()].some((m) => m.file === file || fs.realpathSync(m.file) === real)) return;
      const split = file.match(/-(\d{5})-of-(\d{5})\.gguf$/i);
      if (split) {
        if (split[1] !== "00001") return;
        for (let i = 2; i <= Number(split[2]); i++) bytes += fs.statSync(file.replace("-00001-of-", `-${String(i).padStart(5, "0")}-of-`)).size;
      }
      let name = label.replace(/(-00001-of-\d{5})?\.gguf$/i, "");
      for (let i = 2; found.has(name); i++) name = `${name.replace(/ \(\d+\)$/, "")} (${i})`;
      found.set(name, { name, file, bytes });
    } catch { /* unreadable or incomplete download */ }
  };
  for (const dir of dirs) {
    walk(dir, 6, (file) => {
      if (!/\.gguf$/i.test(file)) return;
      const base = path.basename(file);
      if (/mmproj/i.test(base)) projectors.set(path.dirname(file), file);
      else if (!/(^ggml-vocab|per_layer|[-_]ple[-_.]|^mtp[-_]|dflash)/i.test(base)) add(file, base);
    }, { n: 20_000 });
  }
  if (dirs.some((d) => d.startsWith(home))) ollama((file, name) => add(file, name));
  for (const m of found.values()) m.mmproj = projectors.get(path.dirname(m.file));
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** NVIDIA's own build of llama.cpp, once `cuda.ts` has set it up. Same version as the one in the installer. */
export const CUDA_VERSION = "b13806";
export const cudaDir = () => path.join(process.env.TOKENCODE_HOME ?? path.join(home, ".tokencode"), `llama-cuda-${CUDA_VERSION}`);
export const cudaReady = () => path.join(cudaDir(), ".tokencode-ready");
export function cudaServer(): string | null {
  const file = path.join(cudaDir(), win ? "llama-server.exe" : "llama-server");
  return fs.existsSync(cudaReady()) && fs.existsSync(file) ? file : null;
}
/** The llama.cpp for Dory 2.0, once `dory.ts` has set it up. */
export const DORY_VERSION = "c7a200958-2";
export const doryDir = () => path.join(process.env.TOKENCODE_HOME ?? path.join(home, ".tokencode"), `llama-dory-${DORY_VERSION}`);
export const doryReady = () => path.join(doryDir(), ".tokencode-ready");
export function doryServer(): string | null {
  const file = path.join(doryDir(), win ? "llama-server.exe" : "llama-server");
  return fs.existsSync(doryReady()) && fs.existsSync(file) ? file : null;
}
/** The same for NVIDIA cards. */
export const doryCudaDir = () => `${doryDir()}-cuda`;
export const doryCudaServer = () => { const f = path.join(doryCudaDir(), "llama-server.exe"); return fs.existsSync(path.join(doryCudaDir(), ".tokencode-ready")) && fs.existsSync(f) ? f : null; };
/** The model type is the first entry of a GGUF file. Kept, as the model menu asks often. */
const types = new Map<string, boolean>();
export function isDory(file: string): boolean {
  let is = types.get(file);
  if (is === undefined) {
    const buf = Buffer.alloc(4096);
    try { const f = fs.openSync(file, "r"); try { fs.readSync(f, buf, 0, buf.length, 0); } finally { fs.closeSync(f); } } catch { return false; }
    types.set(file, (is = buf.includes("general.architecture\x08\0\0\0\x05\0\0\0\0\0\0\0dory2", 0, "latin1")));
  }
  return is;
}
/** The file asks for 4 passes through its layers. NVIDIA suggests starting with 2, which is quicker and takes half the context memory. */
export const DORY_LOOPS = 2;
export const bundledServer = (dir = path.dirname(process.execPath)) => path.join(dir, "llama", win ? "llama-server.exe" : "llama-server"); // shipped by the installer

export function findLlamaServer(configured?: string, bundledDir = path.dirname(process.execPath)): string | null {
  const exe = win ? "llama-server.exe" : "llama-server";
  const fixed: (string | null | undefined)[] = [
    configured,
    Bun.which("llama-server"),
    path.join(home, "llama.cpp", "build", "bin", "Release", exe),
    path.join(home, "llama.cpp", "build", "bin", exe),
    path.join("C:\\llama.cpp", exe),
    cudaServer(), // your own llama.cpp, above, always comes first
    bundledServer(bundledDir),
  ];
  return fixed.find((p): p is string => !!p && fs.existsSync(p)) ?? null;
}

/** Arguments are passed without a shell, so paths with spaces need no quoting. */
export function launchArgs(server: string, m: LocalModel, context = 32768, tuned: string[] = [], seats = 1): { full: string[]; minimal: string[] } {
  const minimal = [server, "-m", m.file, "--host", "127.0.0.1", "--port", String(LOCAL_PORT), "--jinja", "-a", m.name.replaceAll(",", " "), "-c", String(context)];
  const full = [...minimal, ...(seats > 1 ? ["-np", String(seats), "--kv-unified"] : ["-np", "1"]), ...(tuned.includes("--cache-ram") ? [] : ["--cache-ram", "2048"])];
  // Models such as Qwen4 save their state (63 MB there) at up to 32 points of a chat. Six are enough, and leave 1.6 GB for the experts.
  if (os.totalmem() < 24 * 1024 ** 3) full.push("--ctx-checkpoints", "6");
  full.push(...recallArgs());
  // Never add -ot, -ngl or -ncmoe here: any of them turns off llama.cpp's own fitting to the graphics card. The optimizer
  // may, with values it worked out and timed on this computer.
  if (/qwen4/i.test(m.name) || (modelSettings()[m.file]?.shape?.layout.lazy ?? 0) > 0) full.push("--lazy-mode", "on");
  if (isDory(m.file)) full.push("--override-kv", `dory2.num_loops=int:${DORY_LOOPS}`);
  if (m.mmproj) full.push("--mmproj", m.mmproj);
  return { full: [...full, ...tuned], minimal };
}

/** What tokencode worked out about each model file. */
export interface Settings { context?: number; /** the context the user chose, in tokens. Without it the size is worked out */ wish?: number; shape?: { bytes: number; layout: Layout; v?: number }; speed?: Tuned; /** how long it thinks. Kept under the name of the model, not its file */ thinking?: Level; /** start it for a swarm, if it fits on the card whole */ swarm?: boolean }
const settingsFile = () => path.join(process.env.TOKENCODE_HOME ?? path.join(home, ".tokencode"), "model-settings.json");
export function modelSettings(): Record<string, Settings> {
  try { return JSON.parse(fs.readFileSync(settingsFile(), "utf8")) ?? {}; } catch { return {}; }
}
export function saveSettings(file: string, s: Settings): void {
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify({ ...modelSettings(), [file]: { ...modelSettings()[file], ...s } }, null, 2));
}

const stateFile = () => path.join(home, ".tokencode", "last-model.json");
export function rememberModel(engine: string, model: string) {
  try {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    fs.writeFileSync(stateFile(), JSON.stringify({ engine, model }));
  } catch { /* only a convenience */ }
}
export function lastModel(): { engine: string; model: string } | null {
  try { return JSON.parse(fs.readFileSync(stateFile(), "utf8")); } catch { return null; }
}

/** The last one used; otherwise the largest that fits in memory with room to spare. */
export function pickModel(models: LocalModel[], last = lastModel()?.model, ram = os.totalmem()): LocalModel | undefined {
  const bySize = [...models].sort((a, b) => b.bytes - a.bytes);
  return models.find((m) => m.name === last) ?? bySize.find((m) => m.bytes < ram * 0.8) ?? bySize.at(-1);
}
