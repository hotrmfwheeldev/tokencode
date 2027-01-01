/** What this computer has, and which engine suits it. Everything here is read, never guessed from a list of PCs. */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";

const GiB = 1024 ** 3;
export interface Gpu { name: string; bytes: number; /** NVIDIA only */ index?: number; driver?: string; arch?: string }
export interface Hardware {
  gpus: Gpu[]; vram: number; ram: number; memory: number; disk: number;
  cpu: string; cores: number; platform: string;
  /** One memory for processor and graphics, as on Apple chips. */
  unified: boolean;
  /** The RTX 50 card Basalt can use, if there is one. */
  blackwell: Gpu | null;
  engine: "basalt" | "llama.cpp"; why: string;
}

export const run = (cmd: string, args: string[], ms = 60_000, env?: Record<string, string>) => new Promise<{ code: number | null; out: string }>((resolve) => {
  const p = spawn(cmd, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout: ms, env: { ...process.env, ...env } });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  p.on("error", () => resolve({ code: -1, out: "" }));
  p.on("close", (code) => resolve({ code, out }));
});

/** Graphics chips that borrow normal memory add no room. */
const SHARED = /\b(UHD|HD Graphics|Iris|Radeon(\(TM\))? (Graphics|\d{3}M)|Vega \d+ Graphics|llvmpipe|Intel\(R\) Graphics)\b/i;
/** These share too, but are quick enough to be worth using for everything. */
const UNIFIED = /\b(Apple M\d|Radeon.* 80[4-6]0S|GB10|N1X|DGX Spark|RTX Spark)\b/i;

/** `llama-server --list-devices`: any maker's card that llama.cpp can use. */
export function parseDevices(text: string): Gpu[] {
  return [...text.matchAll(/^\s+\w+: (.+) \((\d+) MiB, \d+ MiB free\)/gm)].map((m) => ({ name: m[1]!, bytes: Number(m[2]) * 1024 ** 2 })).filter((g) => !SHARED.test(g.name));
}
/** `nvidia-smi --query-gpu=index,name,memory.total,driver_version,compute_cap --format=csv,noheader,nounits` */
export function parseNvidia(text: string): Gpu[] {
  return text.split("\n").map((l) => l.split(",").map((s) => s.trim())).filter((c) => c.length === 5 && /^\d+$/.test(c[0]!) && /^\d+$/.test(c[2]!))
    .map((c) => ({ index: Number(c[0]), name: c[1]!, bytes: Number(c[2]) * 1024 ** 2, driver: c[3], arch: c[4] }));
}

export interface Free { vram: number; memory: number; /** all of the computer's memory, for tests */ ram?: number }
/** What a model may use at this moment, after 1 GiB per card that llama.cpp keeps clear and 2 GiB for other programs. */
export function judgeFree(devices: string, smi: string, available: number): Free {
  const nvidia = new Map(smi.split("\n").map((l) => l.split(",").map((s) => s.trim())).filter((c) => c.length === 2 && /^\d+$/.test(c[1]!)).map((c) => [c[0]!, Number(c[1])]));
  const cards = [...devices.matchAll(/^\s+\w+: (.+) \((\d+) MiB, (\d+) MiB free\)/gm)].map((m) => ({ name: m[1]!, free: Number(m[3]) * 1024 ** 2 })).filter((g) => !SHARED.test(g.name));
  const own = cards.filter((g) => !UNIFIED.test(g.name)), memory = Math.max(0, available - 2 * GiB);
  if (!own.length && cards.length) return { vram: Math.min(Math.max(0, cards[0]!.free - GiB), memory), memory: 0 };
  // Vulkan may report only its own use as taken; NVIDIA's tool counts every program.
  return { vram: own.reduce((n, g) => n + Math.max(0, Math.min(g.free, (nvidia.get(g.name) ?? Infinity) * 1024 ** 2) - GiB), 0), memory };
}
export async function freeNow(server: string): Promise<Free> {
  const [devices, smi] = await Promise.all([
    run(server, ["--list-devices"], 20_000), run("nvidia-smi", ["--query-gpu=name,memory.free", "--format=csv,noheader,nounits"], 15_000),
  ]);
  let available = os.freemem();
  if (process.platform === "linux") try { available = Number(fs.readFileSync("/proc/meminfo", "utf8").match(/^MemAvailable:\s+(\d+)/m)![1]) * 1024; } catch { /* keep the other number */ }
  if (process.platform === "darwin") available = Math.max(available, os.totalmem() * 0.6); // it counts files kept in memory as used
  return judgeFree(devices.out, smi.code === 0 ? smi.out : "", available);
}

/** Graphics memory that is free with a model loaded, on a computer with one NVIDIA card. */
export async function cardLeft(): Promise<number | undefined> {
  const r = await run("nvidia-smi", ["--query-gpu=memory.free", "--format=csv,noheader,nounits"], 5000), rows = r.code === 0 ? [...r.out.matchAll(/^(\d+)\s*$/gm)] : [];
  return rows.length === 1 ? Number(rows[0]![1]) * 1024 ** 2 : undefined;
}

export interface Use { used: number; total: number }
let card: Use | null | undefined, asked = 0;
/** For the meter in the page. Without NVIDIA's tool the card is left out, and not asked about again. */
export async function load(): Promise<{ memory: Use; graphics: Use | null }> {
  if (card !== null && Date.now() - asked > 4000) {
    asked = Date.now();
    const r = await run("nvidia-smi", ["--query-gpu=memory.used,memory.total", "--format=csv,noheader,nounits"], 5000);
    const rows = r.code === 0 ? [...r.out.matchAll(/^(\d+), (\d+)\s*$/gm)] : [];
    card = rows.length ? rows.reduce((n, m) => ({ used: n.used + Number(m[1]) * 1024 ** 2, total: n.total + Number(m[2]) * 1024 ** 2 }), { used: 0, total: 0 }) : null;
  }
  return { memory: { used: os.totalmem() - os.freemem(), total: os.totalmem() }, graphics: card ?? null };
}

export interface Raw { devices: Gpu[]; nvidia: Gpu[]; ram: number; disk: number; cpu: string; cores: number; platform: string; cpuArch: string }

/** `vram` and `memory` are what a model may use, after room for the system, a browser and the screen. */
export function judge(r: Raw): Hardware {
  const gpus = r.devices.length ? r.devices.map((d) => ({ ...r.nvidia.find((n) => n.name === d.name), ...d })) : r.nvidia;
  const own = gpus.filter((g) => !UNIFIED.test(g.name)), unified = !own.length && gpus.length > 0;
  const memory = Math.max(GiB, Math.min(r.ram - 6 * GiB, r.ram * 0.8));
  const base = {
    gpus, unified, ram: r.ram, disk: r.disk, cpu: r.cpu, cores: r.cores, platform: r.platform,
    vram: unified ? Math.min(gpus[0]!.bytes, memory) : own.reduce((n, g) => n + Math.max(0, g.bytes - 1.2 * GiB), 0),
    memory: unified ? 0 : memory,
  };
  // 12.0 is NVIDIA's own number for the RTX 50 series, so new cards of that family count without a list of names.
  const card = r.nvidia.filter((g) => g.arch === "12.0").sort((a, b) => b.bytes - a.bytes)[0];
  const no = (why: string): Hardware => ({ ...base, blackwell: null, engine: "llama.cpp", why });
  if (!card) return no(r.nvidia.length ? "Basalt needs an RTX 50 card, so llama.cpp is used." : gpus.length ? "Works on this graphics card." : "No graphics card found, so models run on the processor. Expect slow replies.");
  if (!["win32", "linux"].includes(r.platform) || r.cpuArch !== "x64") return no("Basalt needs 64-bit Windows or Linux, so llama.cpp is used.");
  if (parseInt(card.driver ?? "") < 580) return no(`Update the NVIDIA driver to 580 or newer to use Basalt. Version ${card.driver} is installed, so llama.cpp is used.`);
  return { ...base, blackwell: card, engine: "basalt", why: "Made for RTX 50 cards. Models it does not support run on llama.cpp." };
}

export async function hardware(server: string | null, folder = os.homedir()): Promise<Hardware> {
  const [devices, nvidia] = await Promise.all([
    server ? run(server, ["--list-devices"], 20_000).then((r) => parseDevices(r.out)) : [],
    run("nvidia-smi", ["--query-gpu=index,name,memory.total,driver_version,compute_cap", "--format=csv,noheader,nounits"], 15_000).then((r) => (r.code === 0 ? parseNvidia(r.out) : [])),
  ]);
  let disk = Infinity;
  try { const s = fs.statfsSync(folder); disk = s.bavail * s.bsize; } catch { /* unknown */ }
  const cpus = os.cpus();
  return judge({ devices, nvidia, ram: os.totalmem(), disk, cpu: (cpus[0]?.model ?? "").replace(/\((R|TM)\)|CPU|@.*$|\d+-Core Processor/gi, "").replace(/\s+/g, " ").trim(), cores: cpus.length, platform: process.platform, cpuArch: process.arch });
}
