/**
 * Basalt (github.com/jesdga95/basalt, MIT): an engine for NVIDIA RTX 50 cards with its own model files.
 * tokencode installs a pinned release into ~/.tokencode/basalt and writes one config file per model.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run, type Hardware } from "./hardware";

const GiB = 1024 ** 3, win = process.platform === "win32";
export const BASALT_PORT = 8738;
export const VERSION = "0.11.0";
export const home = () => path.join(process.env.TOKENCODE_HOME ?? path.join(os.homedir(), ".tokencode"), "basalt");
const tree = () => path.join(home(), `basalt-v${VERSION}-${win ? "windows" : "linux"}-x64`);
const exe = () => path.join(tree(), "bin", win ? "basalt.exe" : "basalt");
const done = () => path.join(tree(), ".tokencode-ready");
export const installed = () => fs.existsSync(done()) && fs.existsSync(exe());

// ---- models

/** Sizes in GiB, from Basalt's own model guides for this version. Experts may spill to normal memory; the rest may not. */
export interface Pack {
  model: string; repo: string; file: string; bits: number;
  dense: number; experts: number; drafter: number; perToken: number; ram: number; active: number;
  /** Converted by someone other than Basalt's author. Basalt's guides link to these. */
  community?: boolean;
}
const qwen = (file: string, bits: number, experts: number, community = true): Pack =>
  ({ model: "qwen4", repo: community ? "florian862-art/Qwen4-35B-A3B-STQ-Basalt" : "jesdga/Qwen4-35B-A3B-Basalt", file: `Qwen4-35B-A3B-${file}.basalt`, bits, dense: 4, experts, drafter: 0.5, perToken: 12_083, ram: 0, active: 8 / 256, community });
const muse = (file: string, bits: number, dense: number, community = true): Pack =>
  ({ model: "muse", repo: community ? "florian862-art/Muse-Glimmer-1.5-30B-STQ-Basalt" : "jesdga/Muse-Glimmer-1.5-Basalt", file: `Muse-Glimmer-1.5-30B-${file}.basalt`, bits, dense: dense + 0.8, experts: 0, drafter: 1.74, perToken: 7_800, ram: 1.61, active: 1, community });
export const PACKS: Pack[] = [
  qwen("STQ-2.000bpw-6GB-8GB", 2, 7.65), qwen("STQ-2.500bpw-8GB", 2.5, 9.52), qwen("STQ-2.750bpw-12GB", 2.75, 10.46),
  qwen("STQ-3.000bpw-16GB", 3, 11.4), qwen("STQ-4.000bpw-24GB", 4, 15.15), qwen("NVFP4", 4.5, 17.04, false),
  muse("STQ-2.00bpw-Attn2.50", 2.09, 7.54), muse("STQ-2.50bpw-Attn3.00", 2.59, 9), muse("STQ-3.00bpw-Attn3.50", 3.09, 10.47), muse("STQ-3.50bpw-Attn4.00", 3.59, 11.93), muse("NVFP4", 4.5, 14.6, false),
  { model: "inkling", repo: "jesdga/Inkling-2-Mini-Basalt", file: "Inkling-2-Mini-NVFP4-MX8.basalt", bits: 4.5, dense: 3.2, experts: 14.71, drafter: 0.48, perToken: 20_600, ram: 0.86, active: 8 / 128 },
];
export const packName = (p: Pack) => p.file.replace(/\.basalt$/, "");

export interface PackFit { context: number; draft: boolean; /** share of the experts on the card */ onCard: number }
/** Does it fit at this context? The card is a single one: these files cannot be spread over several here. */
export function fitPack(p: Pack, hw: Hardware, context: number): PackFit | null {
  if (!hw.blackwell) return null;
  const small = hw.blackwell.bytes < 10 * GiB; // Basalt's guide: 32k context and the lighter drafter
  if (small && context > 32768) return null;
  const card = hw.blackwell.bytes / GiB - 1.2 - 0.7; // the screen and other programs, then Basalt's own reserve
  // Windows lets a program pin only part of the memory. Beyond it, experts would be read from disk.
  const memory = Math.min(hw.memory / GiB, hw.platform === "win32" ? (hw.ram / GiB) * 0.45 : Infinity);
  for (const draft of small ? [false] : [true, false]) {
    const room = card - p.dense - (draft ? p.drafter : 0) - (p.perToken * context) / GiB;
    if (room < 0) continue;
    const onCard = p.experts ? Math.min(1, room / p.experts) : 1;
    if (p.ram + p.experts * (1 - onCard) <= memory) return { context, draft, onCard };
  }
  return null;
}

/** One file per model, in Basalt's own format. Its presence is what puts the model in tokencode's menu. */
const configs = () => path.join(home(), "models");
export function configure(p: Pack, file: string, fit: PackFit, hw: Hardware): string {
  fs.mkdirSync(configs(), { recursive: true });
  const target = path.join(configs(), `${packName(p)}.json`);
  const model: Record<string, unknown> = { model: file, alias: packName(p), gpu: String(hw.blackwell?.index ?? 0), kv: "int8", "max-context": fit.context, vision: "dynamic" };
  if (!fit.draft) model[p.experts ? "drafter" : "spec"] = p.experts ? "mtp" : 0;
  fs.writeFileSync(target, JSON.stringify({ version: 2, models: [model], server: { host: "127.0.0.1", port: BASALT_PORT, "health-loading": "503" } }, null, 2));
  return target;
}
const libs = () => (win ? [] : ["env", `LD_LIBRARY_PATH=${path.join(tree(), "lib")}`]);
export const check = (config: string) => run([...libs(), exe()][0]!, [...libs(), exe(), "config", "check", config].slice(1), 60_000);

/** Model name to start command, for models that are still on disk. */
export function profiles(): Record<string, string[]> {
  if (!installed()) return {};
  const out: Record<string, string[]> = {};
  let names: string[] = [];
  try { names = fs.readdirSync(configs()).filter((f) => f.endsWith(".json")).sort(); } catch { return {}; }
  for (const f of names) {
    const config = path.join(configs(), f);
    try { if (fs.existsSync(JSON.parse(fs.readFileSync(config, "utf8")).models[0].model)) out[f.slice(0, -5)] = [...libs(), exe(), "serve", "--config", config]; } catch { /* not ours or damaged */ }
  }
  return out;
}

// ---- setup

export interface Part { name: string; url: string; bytes: number; sha256: string }
const NV = "https://developer.download.nvidia.com/compute/cuda/redist/libcublas";
/** The engine, NVIDIA's maths library it needs, and uv, which builds its private Python. Checksums are pinned. */
export const PARTS: Part[] = win
  ? [
      { name: "basalt.zip", url: `https://github.com/jesdga95/basalt/releases/download/v${VERSION}/basalt-v${VERSION}-windows-x64.zip`, bytes: 106_434_979, sha256: "9858b53058cb57808cb44b49049cc90360767dee3efe430eceeefa06fdb1db65" },
      { name: "uv.zip", url: "https://files.pythonhosted.org/packages/bf/58/06a44d31faa6c149eb8ff52b5f8788a1a7ab49a99600d648c49c96d0f53d/uv-0.14.0-py3-none-win_amd64.whl", bytes: 15_904_029, sha256: "bf2aa77b0798ddc74520593c4a89f37deca603761eec08a792587a934f42ecb3" },
      { name: "cublas.zip", url: `${NV}/windows-x86_64/libcublas-windows-x86_64-13.1.0.3-archive.zip`, bytes: 403_672_823, sha256: "4ac4847bbe4f7709b244956fcfc32197a2954ee70b155cb67eebd9ee26f7e339" },
    ]
  : [
      { name: "basalt.tar.gz", url: `https://github.com/jesdga95/basalt/releases/download/v${VERSION}/basalt-v${VERSION}-linux-x64.tar.gz`, bytes: 111_094_181, sha256: "393250d0c20e77e64867fb1edc11b9703d5d31d4ea129343b500070515854fdc" },
      { name: "uv.zip", url: "https://files.pythonhosted.org/packages/82/2e/71128f4d8235d7d82560f0c9ab305f26880a2122e4402f464dff7aae14f1/uv-0.14.0-py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64.whl", bytes: 17_846_710, sha256: "db600d1278ae358b79cad74f956e1e147a9d234303dbf67c2749bb9f0446bb66" },
      { name: "cublas.tar.xz", url: `${NV}/linux-x86_64/libcublas-linux-x86_64-13.1.0.3-archive.tar.xz`, bytes: 838_952_932, sha256: "88bc951efd906032a371153ca61975e0d9c4761e4012169169a6b3a47931606e" },
    ];

const find = (dir: string, name: RegExp): string[] => fs.readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => name.test(path.basename(f))).map((f) => path.join(dir, f));

/** Unpack what `fetch` has put in `from`, build the Python environment, then let Basalt check itself. */
export async function setup(from: string, needsCard = true): Promise<void> {
  const must = async (what: string, cmd: string, args: string[], ms = 600_000, env?: Record<string, string>) => {
    const r = await run(cmd, args, ms, env);
    if (r.code !== 0) throw new Error(`Setting up Basalt failed while ${what}.${r.out ? `\n${r.out.trim().slice(-400)}` : ""}`);
  };
  // Windows has shipped this tar since 2018. It reads zip files, which GNU tar does not.
  const tar = win ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
  const open = async (part: string, to: string) => {
    fs.rmSync(to, { recursive: true, force: true });
    fs.mkdirSync(to, { recursive: true });
    const file = path.join(from, part);
    if (!win && part.endsWith(".zip")) await must("unpacking", "unzip", ["-q", file, "-d", to]);
    else await must("unpacking", tar, ["-xf", file, "-C", to]);
  };
  const tmp = path.join(home(), "unpack");
  try {
    fs.rmSync(tree(), { recursive: true, force: true });
    await open(PARTS[0]!.name, path.join(tmp, "basalt"));
    fs.renameSync(path.join(tmp, "basalt", path.basename(tree())), tree());
    await open(PARTS[1]!.name, path.join(tmp, "uv"));
    await open(PARTS[2]!.name, path.join(tmp, "cublas"));
    const dir = win ? path.join(tree(), "bin") : path.join(tree(), "lib");
    fs.mkdirSync(dir, { recursive: true });
    for (const f of find(path.join(tmp, "cublas"), win ? /^cublas(Lt)?64_13\.dll$/i : /^libcublas(Lt)?\.so\.13$/)) fs.copyFileSync(f, path.join(dir, path.basename(f)));
    const uv = find(path.join(tmp, "uv"), win ? /^uv\.exe$/i : /^uv$/).find((f) => fs.statSync(f).isFile());
    if (!uv) throw new Error("Setting up Basalt failed: uv is missing from its download.");
    if (!win) fs.chmodSync(uv, 0o755);
    await must("installing its Python packages", uv, ["sync", "--frozen", "--project", tree()], 900_000, { UV_PYTHON_INSTALL_DIR: path.join(home(), "python"), UV_CACHE_DIR: path.join(tmp, "cache"), UV_LINK_MODE: "copy" });
    const cmd = [...libs(), exe(), "doctor", "--json"], r = await run(cmd[0]!, cmd.slice(1), 120_000);
    let checks: { id: string; status: string; message: string }[];
    try { checks = JSON.parse(r.out.slice(r.out.indexOf("{"))).checks; } catch { throw new Error(`Basalt did not start (code ${r.code}).${r.out ? `\n${r.out.trim().slice(-400)}` : ""}`); }
    const bad = checks.filter((c) => c.status === "fail" && (needsCard || !["driver", "gpu"].includes(c.id)));
    if (bad.length) throw new Error(`Basalt is not happy with this computer: ${bad.map((c) => c.message).join("; ")}`);
    fs.writeFileSync(done(), VERSION);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
