/**
 * Model browser: finds GGUF models on Hugging Face, picks the variant that suits this computer, downloads
 * it and works out its settings. Speeds are rough estimates for comparing variants, not promises.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readLayout, type Layout } from "./gguf";
import * as basalt from "./basalt";
import * as dory from "./dory";
import { hardware, judge as judgeHardware, run, type Hardware } from "./hardware";
import { findModels, isDory, saveSettings, type LocalModel } from "./models";

const GB = 1e9, GiB = 1024 ** 3;
export type Goal = "balanced" | "accuracy" | "speed" | "context";
export interface HubFile { path: string; bytes: number; sha256?: string }
export interface Variant { repo: string; name: string; bytes: number; parts: HubFile[] }
export interface Fit { context: number; speed: number; score: number; quality: number }
export interface Choice extends Variant { fit: Fit | null; needs: number; bits: number; engine: "llama.cpp" | "basalt"; community?: boolean }
export interface Plan { repos: string[]; arch: string; runs: boolean | null; maxContext: number; vision: boolean; best: Choice | null; choices: Choice[]; /** bytes still to fetch before the first Basalt model can run */ setup: number }

/** Starting points. Which file is best is worked out from the live repositories, so new uploads count. */
/** `file` fixes the variant, `menu` offers it in the model menu as well, for one click. */
export const FEATURED: { id: string; name: string; by: string; about: string; repos: string[]; file?: string; bytes?: number; arch?: string; menu?: string }[] = [
  { id: "qwen4", name: "Qwen4 35B-A3B", by: "Alibaba", about: "Mixture of experts, so it stays quick when it does not fit the graphics card.", repos: ["unsloth/Qwen4-35B-A3B-GGUF"] },
  { id: "muse", name: "Muse Glimmer 1.5 30B", by: "Meta", about: "Dense model for coding and agents. Needs a large graphics card to be quick.", repos: ["unsloth/Muse-Glimmer-1.5-30B-GGUF", "bartowski/Muse-Glimmer-1.5-30B-GGUF"] },
  { id: "inkling", name: "Inkling 2 Mini 26B", by: "Thinking Machines", about: "Mixture of experts with small variants that suit 16 GB computers.", repos: ["unsloth/Inkling-2-Mini-GGUF", "bartowski/Inkling-2-Mini-GGUF"] },
  { id: "dory", name: "Dory 2.0 4B", by: "NVIDIA", about: "Very small. It repeats its layers to think harder.", repos: ["maternion/Nemotron-Labs-Dory2.0-4B-GGUF"] },
  { id: "dory-free", name: "Dory 2.0 4B uncensored", by: "javiermtinez, from NVIDIA's model", about: "Dory 2.0 with its refusals removed by a community member, in 4 bits. Small enough to fit an 8 GB card whole.",
    repos: ["javiermtinez/NVIDIA-Nemotron-Labs-Dory2.0-4B-abliterated-GGUF"], file: "NVIDIA-Nemotron-Labs-Dory2.0-4B-abliterated-Q4_K_M", bytes: 2.69e9, arch: "dory2", menu: "Dory 2.0 4B uncensored, Q4" },
];

// ---- this computer

/** For a computer described by hand, as in tests. */
export const budget = (gpus: { name: string; bytes: number }[], ram: number, disk = Infinity): Hardware =>
  judgeHardware({ devices: gpus, nvidia: [], ram, disk, cpu: "", cores: 1, platform: process.platform, cpuArch: process.arch });
export const modelFolder = () => path.join(os.homedir(), "models");

/** Does this llama.cpp know the model type? Its names are stored as text in the program. null: cannot tell. */
const known = new Map<string, Buffer[]>();
export function supports(server: string | null, arch: string): boolean | null {
  if (!server) return null;
  let files = known.get(server);
  if (!files) {
    const dir = path.dirname(fs.realpathSync(server));
    files = ["llama.dll", "libllama.so", "libllama.dylib", path.basename(server)].map((f) => path.join(dir, f)).filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f)).filter((b) => b.includes("\0qwen3moe\0"));
    known.set(server, files);
  }
  return files.length ? files.some((b) => b.includes(`\0${arch}\0`)) : null;
}

// ---- choosing

const WORK = 0.7 * GB; // working buffers
const CONTEXTS = [16384, 32768, 49152, 65536, 98304, 131072, 262144];
const WEIGHTS: Record<Goal, { quality: number; speed: number; context: number }> = {
  balanced: { quality: 3, speed: 0.5, context: 0.25 },
  accuracy: { quality: 9, speed: 0.15, context: 0.1 },
  speed: { quality: 1.5, speed: 1.5, context: 0.1 },
  context: { quality: 2.5, speed: 0.25, context: 1 },
};
/** 1 = like the original. Small below 3 bits, nearly flat above 5. */
const qualityOf = (bits: number) => 1 - 0.55 * Math.exp(-(Math.max(1, bits) - 1) * 0.95);

export function estimate(l: Layout, hw: { vram: number; memory: number }, context: number): { needs: number; speed: number } {
  const work = WORK, kv = l.perToken * context + l.window, dense = l.resident - l.experts;
  const needs = l.resident + kv + work;
  // The graphics card takes the context and dense layers first, then as many experts as fit.
  let room = hw.vram - (hw.vram ? work : 0);
  const denseFast = Math.min(dense, Math.max(0, room - (l.experts ? kv : kv * Math.min(1, Math.max(0, room) / (dense + kv)))));
  room -= denseFast + kv;
  const expertsFast = denseFast >= dense ? Math.min(l.experts, Math.max(0, room)) : 0;
  const fast = denseFast + expertsFast * l.active, slow = dense - denseFast + (l.experts - expertsFast) * l.active;
  return { needs, speed: 1 / (l.passes * (fast / (180 * GB) + slow / (30 * GB)) + 0.006) };
}
export function rate(l: Layout, hw: Hardware, goal: Goal, limit = Infinity): Fit | null {
  const w = WEIGHTS[goal], quality = qualityOf(l.bits);
  let best: Fit | null = null;
  for (const context of [...CONTEXTS.filter((c) => c < l.context), l.context].filter((c) => c <= 262144 && c <= limit)) {
    const e = estimate(l, hw, context);
    if (e.needs > hw.vram + hw.memory) continue;
    const score = quality ** w.quality * Math.min(1, e.speed / 40) ** w.speed * Math.min(1, context / 131072) ** w.context * Math.min(1, context / 32768) ** 0.5; // under 32k an agent keeps having to summarise
    if (!best || score > best.score) best = { context, speed: e.speed, score, quality };
  }
  return best;
}

/** File name on this computer. */
const localName = (f: HubFile) => path.posix.basename(f.path).replace(/\.gguf_file$/i, ".gguf");

/** Basalt files for one of the suggested models that fit this computer, best first. */
export function packs(repos: string[], hw: Hardware, goal: Goal, limit = Infinity): Choice[] {
  if (hw.engine !== "basalt") return [];
  const id = FEATURED.find((f) => f.repos[0] === repos[0])?.id, w = WEIGHTS[goal];
  return basalt.PACKS.filter((p) => p.model === id).flatMap((p): Choice[] => {
    let best: Fit | null = null;
    for (const context of CONTEXTS.filter((c) => c <= limit)) {
      const f = basalt.fitPack(p, hw, context);
      if (!f) continue;
      const quality = qualityOf(p.bits + 0.5), fast = p.dense + p.experts * p.active * f.onCard, slow = p.experts * p.active * (1 - f.onCard); // its codes lose less than GGUF's at the same size
      const speed = (f.draft ? 2 : 1.4) / ((fast * GiB) / (180 * GB) + (slow * GiB) / (30 * GB) + 0.006); // used to rank only, never shown
      const score = quality ** w.quality * Math.min(1, speed / 60) ** w.speed * Math.min(1, context / 131072) ** w.context * Math.min(1, context / 32768) ** 0.5;
      if (!best || score > best.score) best = { context, speed, score, quality };
    }
    return best ? [{ repo: p.repo, name: basalt.packName(p), bytes: 0, parts: [], fit: best, needs: 0, bits: p.bits, engine: "basalt", community: p.community }] : [];
  }).sort((a, b) => b.fit!.score - a.fit!.score);
}

/** Group a repository's files into variants. Split files become one variant; helper files are left out. */
export function variants(repo: string, files: HubFile[]): Variant[] {
  const groups = new Map<string, HubFile[]>();
  // Unsloth's looped models keep the files that plain llama.cpp can read in this folder, under another
  // ending. The usual files look the same from their header but only run in Unsloth's own build.
  const plain = files.filter((f) => /^Mainline_Support\/.+\.gguf_file$/i.test(f.path));
  for (const f of plain.length ? plain : files.filter((f) => /\.gguf$/i.test(f.path))) {
    const base = localName(f);
    if (/mmproj|imatrix|(^|[-_.])(mtp|draft|dflash|dspark|eagle\d*)([-_.]|$)|per_layer|^ggml-vocab/i.test(base)) continue;
    const key = path.posix.join(path.posix.dirname(f.path), base.replace(/-\d{5}-of-\d{5}(?=\.gguf$)/i, ""));
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  return [...groups].flatMap(([key, parts]) => {
    parts.sort((a, b) => a.path.localeCompare(b.path));
    const total = Number(localName(parts[0]!).match(/-of-(\d{5})\.gguf$/i)?.[1] ?? 1);
    if (parts.length !== total) return []; // incomplete upload
    return [{ repo, name: path.posix.basename(key).replace(/\.gguf$/i, ""), bytes: parts.reduce((n, p) => n + p.bytes, 0), parts }];
  });
}
/** The image part of a vision model. 8 bits is plenty, and the smaller file leaves room on the graphics card. */
export function projector(files: HubFile[]): HubFile | undefined {
  const all = files.filter((f) => /mmproj[^/]*\.gguf$/i.test(f.path));
  const order = [/q8/i, /[-_.]f16/i, /[-_.]bf16/i, /./];
  return order.map((o) => all.find((f) => o.test(path.posix.basename(f.path)))).find(Boolean);
}

/** The image part sits on the graphics card, or in memory without one. */
const withImage = (hw: Hardware, image?: HubFile): Hardware => {
  const n = image ? image.bytes * 1.2 : 0;
  return hw.vram > n ? { ...hw, vram: hw.vram - n } : { ...hw, memory: hw.memory - n };
};

export interface Progress { name: string; state: "downloading" | "checking" | "setup" | "tuning" | "done" | "failed" | "cancelled"; done: number; total: number; perSecond: number; message?: string; model?: string }

const REPO = /^\w[\w.-]*\/\w[\w.-]*$/;
export function room(dir: string, missing: number): void {
  const s = fs.statfsSync(dir), free = s.bavail * s.bsize;
  if (missing + 2 * GB > free) throw new Error(`Not enough disk space: ${(missing / GB).toFixed(1)} GB is needed and ${(free / GB).toFixed(1)} GB is free.`);
}
/** Two tokencode windows must not write the same file. Returns how to let go. */
export function claim(dir: string): () => void {
  const lock = path.join(dir, ".downloading");
  let owner = 0;
  try { owner = Number(fs.readFileSync(lock, "utf8")); } catch { /* free */ }
  let alive = false;
  if (owner && owner !== process.pid) try { process.kill(owner, 0); alive = true; } catch (e: any) { alive = e.code === "EPERM"; }
  if (alive) throw new Error("Another tokencode window is already downloading this model.");
  fs.rmSync(lock, { force: true });
  try { fs.writeFileSync(lock, String(process.pid), { flag: "wx" }); } catch (e: any) { throw e.code === "EEXIST" ? new Error("Another tokencode window is already downloading this model.") : e; }
  return () => fs.rmSync(lock, { force: true });
}
/** Only plain relative names, so a repository cannot place files elsewhere. */
export const safeName = (p: string) => p.length < 300 && p.split("/").every((s) => /^[\w+()\[\]][\w.+()\[\] -]*$/.test(s) && !/[. ]$/.test(s) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s));

export class Hub {
  progress: Progress | null = null;
  private stop: AbortController | null = null;
  private files = new Map<string, Promise<HubFile[]>>();
  private layouts = new Map<string, Promise<Layout>>();
  private hw: Promise<Hardware> | null = null;

  constructor(private server: () => string | null, private base = "https://huggingface.co", private folder = modelFolder) {}

  /** Is there a llama.cpp to run a downloaded model? */
  ready(): boolean { return !!this.server(); }
  machine(): Promise<Hardware> { return (this.hw ??= hardware(this.server())); }

  private async json(url: string): Promise<any> {
    let res: Response;
    try { res = await fetch(this.base + url, { signal: AbortSignal.timeout(20_000) }); } catch { throw new Error("Cannot reach huggingface.co. Check the internet connection."); }
    if (res.status === 401 || res.status === 403) throw new Error("This model needs a Hugging Face account or approval, so tokencode cannot download it.");
    if (res.status === 404) throw new Error("That model was not found on Hugging Face.");
    if (!res.ok) throw new Error(`Hugging Face answered with an error (HTTP ${res.status}). Try again later.`);
    return res.json();
  }

  async search(text: string): Promise<{ id: string; downloads: number; likes: number }[]> {
    const q = new URLSearchParams({ search: text.slice(0, 100), filter: "gguf", sort: "downloads", direction: "-1", limit: "30" });
    const list = await this.json(`/api/models?${q}`);
    return (Array.isArray(list) ? list : []).filter((m) => REPO.test(m.id)).map((m) => ({ id: m.id, downloads: Number(m.downloads) || 0, likes: Number(m.likes) || 0 }));
  }

  private list(repo: string): Promise<HubFile[]> {
    if (!REPO.test(repo)) return Promise.reject(new Error("That is not a model name."));
    let p = this.files.get(repo);
    if (!p) {
      p = this.json(`/api/models/${repo}/tree/main?recursive=true`).then((list: any[]) =>
        list.filter((f) => f.type === "file" && safeName(String(f.path))).map((f) => ({ path: String(f.path), bytes: Number(f.lfs?.size ?? f.size) || 0, sha256: typeof f.lfs?.oid === "string" ? f.lfs.oid : undefined })));
      this.files.set(repo, p);
      p.catch(() => this.files.delete(repo));
    }
    return p;
  }
  private url = (repo: string, file: string) => `${this.base}/${repo}/resolve/main/${file.split("/").map(encodeURIComponent).join("/")}`;
  private layoutOf(v: Variant): Promise<Layout> {
    const key = `${v.repo}/${v.parts[0]!.path}`;
    let p = this.layouts.get(key);
    if (!p) {
      p = readLayout(v.parts.map((f) => ({ url: this.url(v.repo, f.path), bytes: f.bytes })), fetch, AbortSignal.timeout(60_000));
      this.layouts.set(key, p);
      p.catch(() => this.layouts.delete(key));
    }
    return p;
  }

  async plan(repos: string[], goal: Goal = "balanced", limit = Infinity): Promise<Plan> {
    const whole = await this.machine();
    const got = await Promise.allSettled(repos.map((r) => this.list(r)));
    const lists = got.map((g) => (g.status === "fulfilled" ? g.value : []));
    const hw = withImage(whole, projector(lists.flat()));
    const fixed = FEATURED.find((f) => f.file && repos.length === 1 && f.repos[0] === repos[0])?.file;
    const all = repos.flatMap((r, i) => variants(r, lists[i]!)).filter((v) => !fixed || v.name === fixed).sort((a, b) => a.bytes - b.bytes);
    if (!all.length) {
      const failed = got.find((g) => g.status === "rejected") as PromiseRejectedResult | undefined;
      throw failed?.reason ?? new Error("This repository has no complete GGUF model files.");
    }
    // One header says how the bytes are used; other sizes are scaled from it. The winner's own header is then
    // read, and if that changes the result the next best is checked.
    const exact = new Map<Variant, Layout>();
    const sample = all[Math.floor(all.length / 2)]!;
    const from = await this.layoutOf(sample);
    exact.set(sample, from);
    const guess = (v: Variant): Layout => {
      const k = Math.max(0.05, v.bytes - from.lazy) / from.resident;
      return exact.get(v) ?? { ...from, resident: from.resident * k, experts: from.experts * k, bits: from.bits * k };
    };
    const judge = () => all.map((v): Choice & { l: Layout } => { const l = guess(v); return { ...v, l, engine: "llama.cpp", bits: l.bits, needs: estimate(l, hw, Math.min(16384, l.context)).needs, fit: rate(l, hw, goal, limit) }; });
    const top = (list: ReturnType<typeof judge>) => list.filter((c) => c.fit).sort((a, b) => b.fit!.score - a.fit!.score)[0];
    let list = judge(), best = top(list);
    for (let i = 0; i < 4 && best; i++) {
      const v = all[list.indexOf(best)]!;
      if (exact.has(v)) break;
      exact.set(v, await this.layoutOf(v));
      list = judge();
      best = top(list);
    }
    const strip = ({ l: _l, ...c }: Choice & { l: Layout }): Choice => c;
    const arch = best?.l.arch ?? from.arch;
    // Real file sizes, and only files that are still there.
    const extra = (await Promise.all(packs(repos, whole, goal, limit).map(async (c) => {
      const f = await this.packFile(c.repo, c.name).catch(() => null);
      return f ? { ...c, bytes: f.bytes } : null;
    }))).filter((c) => c !== null);
    const setup = basalt.installed() ? 0 : basalt.PARTS.reduce((n, p) => n + p.bytes, 0);
    const runs = dory.runs(this.server(), arch), usual = best && runs !== false ? strip(best) : null;
    // On an RTX 50 card its own engine wins, unless accuracy or context is what matters and llama.cpp does better.
    const pack = extra[0], prefer = pack && (goal === "balanced" || goal === "speed" || !usual || pack.fit!.score >= usual.fit!.score);
    if (pack) return { repos, arch, runs: true, maxContext: from.context, vision: true, best: prefer ? pack : usual, choices: [...extra, ...(runs === false ? [] : list.map(strip))], setup };
    return { setup: dory.missing(this.server(), arch) ? dory.SIZE : 0, repos, arch, runs, maxContext: from.context, vision: lists.some((l) => !!projector(l)), best: best ? strip(best) : null, choices: list.map(strip) };
  }

  private async packFile(repo: string, name: string): Promise<HubFile> {
    const f = (await this.list(repo)).find((x) => x.path === `${name}.basalt`);
    if (!f) throw new Error("That file is no longer in the repository.");
    return f;
  }

  /** Basalt itself the first time, then the model, then its settings. */
  private async installPack(pack: basalt.Pack, goal: Goal, limit: number, p: Progress, signal: AbortSignal, claimed: (release: () => void) => void): Promise<LocalModel> {
    const hw = await this.machine(), name = basalt.packName(pack), f = await this.packFile(pack.repo, name);
    const context = packs(FEATURED.find((x) => x.id === pack.model)!.repos, hw, goal, limit).find((c) => c.name === name)?.fit?.context;
    const fit = context ? basalt.fitPack(pack, hw, context) : null;
    if (!fit) throw new Error("This model does not fit this computer.");
    const dir = path.join(this.folder(), pack.repo.replace("/", "_"), name), target = path.join(dir, path.posix.basename(f.path));
    const kit = path.join(basalt.home(), "download"), parts = basalt.installed() ? [] : basalt.PARTS;
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(kit, { recursive: true });
    const one = claim(dir);
    claimed(one);
    const two = claim(kit);
    claimed(() => { one(); two(); });
    const have = (t: string) => Math.max(...[t, `${t}.part`].map((x) => { try { return fs.statSync(x).size; } catch { return 0; } }));
    p.total = parts.reduce((n, x) => n + x.bytes, f.bytes);
    // Unpacked, the kit is about twice its download.
    room(dir, parts.reduce((n, x) => n + x.bytes * 3 - have(path.join(kit, x.name)), f.bytes - have(target)));
    if (parts.length) {
      p.name = `Basalt ${basalt.VERSION}`;
      for (const x of parts) await fetchFile(x.url, { path: x.name, bytes: x.bytes, sha256: x.sha256 }, path.join(kit, x.name), p, signal);
      p.state = "setup";
      await basalt.setup(kit);
      fs.rmSync(kit, { recursive: true, force: true });
      if (signal.aborted) throw new Error("cancelled");
    }
    p.name = name;
    await fetchFile(this.url(pack.repo, f.path), f, target, p, signal);
    p.state = "tuning";
    const checked = await basalt.check(basalt.configure(pack, target, fit, hw));
    if (checked.code !== 0) throw new Error(`Basalt refused the settings: ${checked.out.trim().slice(-300)}`);
    p.message = `${Math.round(fit.context / 1024)}k context`;
    return { name, file: target, bytes: f.bytes, engine: "basalt" };
  }

  cancel(): void { this.stop?.abort(); }
  get busy(): boolean { return !!this.stop; }

  /** A download that is not a GGUF model, shown and stopped like the others. */
  async other(name: string, fetch: (p: Progress, signal: AbortSignal) => Promise<void>): Promise<void> {
    if (this.stop) throw new Error("Another download is running.");
    const stop = (this.stop = new AbortController()), p: Progress = (this.progress = { name, state: "downloading", done: 0, total: 0, perSecond: 0 });
    try {
      await fetch(p, stop.signal);
      Object.assign(p, { name, state: "done", model: name });
    } catch (e: any) {
      p.state = stop.signal.aborted ? "cancelled" : "failed";
      p.message = stop.signal.aborted ? "Stopped. Download it again to continue where it left off." : e.message;
      throw e;
    } finally { this.stop = null; }
  }

  /** Download, check, measure. Interrupted downloads continue where they stopped. */
  async install(repo: string, name: string, goal: Goal, limit = Infinity): Promise<LocalModel> {
    if (this.stop) throw new Error("Another download is running.");
    const stop = (this.stop = new AbortController());
    let release = () => {};
    const p: Progress = (this.progress = { name, state: "downloading", done: 0, total: 0, perSecond: 0 });
    try {
      const pack = basalt.PACKS.find((x) => x.repo === repo && basalt.packName(x) === name);
      if (pack) {
        const model = await this.installPack(pack, goal, limit, p, stop.signal, (r) => (release = r));
        p.state = "done";
        p.model = model.name;
        return model;
      }
      const files = await this.list(repo), v = variants(repo, files).find((x) => x.name === name);
      if (!v) throw new Error("That file is no longer in the repository.");
      const image = projector(files), wanted = [...v.parts, ...(image ? [image] : [])];
      const dir = path.join(this.folder(), repo.replace("/", "_"), name); // one folder each, so the right image part is paired
      fs.mkdirSync(dir, { recursive: true });
      release = claim(dir);
      const target = (f: HubFile) => path.join(dir, localName(f));
      const have = (f: string) => { try { return fs.statSync(f).size; } catch { return 0; } };
      p.total = wanted.reduce((n, f) => n + f.bytes, 0);
      const missing = wanted.reduce((n, f) => n + Math.max(0, f.bytes - have(target(f)) - have(`${target(f)}.part`)), 0);
      room(dir, missing);
      for (const f of wanted) await fetchFile(this.url(repo, f.path), f, target(f), p, stop.signal);
      const main = target(v.parts[0]!);
      if (isDory(main) && dory.missing(this.server())) {
        p.name = "the engine for Dory 2.0";
        p.total += dory.SIZE;
        await dory.install(stop.signal, undefined, p);
        p.name = name;
      }
      p.state = "tuning";
      const hw = withImage(await this.machine(), image), l = await this.layoutOf(v);
      const usual = this.server(), server = usual && dory.serverFor(usual, main);
      const context = (server && (await measure(server, main, l, hw, goal, limit))) || rate(l, hw, goal, limit)?.context || Math.min(16384, l.context, limit);
      if (stop.signal.aborted) throw new Error("cancelled");
      saveSettings(main, { context });
      const model = findModels([], [dir]).find((m) => m.file === main);
      if (!model) throw new Error("The model was downloaded but could not be read.");
      p.state = "done";
      p.model = model.name;
      p.message = `${Math.round(context / 1024)}k context`;
      return model;
    } catch (e: any) {
      p.state = stop.signal.aborted ? "cancelled" : "failed";
      p.message = stop.signal.aborted ? "Stopped. Download it again to continue where it left off." : e.message;
      throw e;
    } finally {
      release();
      this.stop = null;
    }
  }
}

/** Continues where a broken download stopped, and keeps only a file whose checksum is right. */
export async function fetchFile(url: string, f: HubFile, target: string, p: Progress, signal: AbortSignal): Promise<void> {
  if (fs.existsSync(target) && fs.statSync(target).size === f.bytes) { p.done += f.bytes; return; }
  const part = `${target}.part`, start = p.done;
  for (let attempt = 0; ; attempt++) {
    const hash = createHash("sha256");
    let at = 0;
    try {
      if (fs.existsSync(part)) {
        p.state = "checking"; // the part already here has to be read to verify the whole
        for await (const c of fs.createReadStream(part, { signal })) { hash.update(c); at += c.length; p.done = start + at; }
      }
      p.state = "downloading";
      if (at < f.bytes) {
        const quiet = new AbortController();
        let timer = setTimeout(() => quiet.abort(), 60_000);
        const res = await fetch(url, { headers: at ? { range: `bytes=${at}-` } : {}, signal: AbortSignal.any([signal, quiet.signal]) });
        if (!res.ok || !res.body) { clearTimeout(timer); throw Object.assign(new Error(`Download failed (HTTP ${res.status}).`), { final: res.status < 500 && res.status !== 429 && res.status !== 408 }); }
        if (at && res.status !== 206) { clearTimeout(timer); await res.body.cancel(); fs.rmSync(part); throw new Error("the server cannot continue a download"); }
        const out = fs.createWriteStream(part, { flags: "a" });
        let failed: Error | null = null;
        out.on("error", (e) => (failed = e));
        let mark = Date.now(), since = 0;
        try {
          for await (const c of res.body as any as AsyncIterable<Uint8Array>) {
            clearTimeout(timer);
            timer = setTimeout(() => quiet.abort(), 60_000);
            if (failed) throw Object.assign(failed as Error, { final: true });
            hash.update(c);
            at += c.length;
            since += c.length;
            p.done = start + at;
            if (!out.write(c)) await new Promise<void>((r) => { const go = () => { out.off("drain", go); out.off("error", go); r(); }; out.once("drain", go); out.once("error", go); });
            const now = Date.now();
            if (now - mark > 1000) { p.perSecond = (since * 1000) / (now - mark); mark = now; since = 0; }
          }
        } finally {
          clearTimeout(timer);
          await new Promise<void>((r) => { out.once("close", () => r()); out.end(); if (out.destroyed) r(); });
        }
      }
      if (at < f.bytes) throw new Error("the connection ended early");
      if (at !== f.bytes || (f.sha256 && hash.digest("hex") !== f.sha256)) {
        fs.rmSync(part, { force: true });
        throw Object.assign(new Error("The downloaded file was damaged, so it was removed. Try again."), { final: true });
      }
      fs.renameSync(part, target);
      return;
    } catch (e: any) {
      if (signal.aborted || e.final || attempt >= 6) throw e;
      p.done = start;
      await new Promise((r) => setTimeout(r, Math.min(15_000, 500 * 2 ** attempt)));
    }
  }
}

/** Keeps the context in 8 bits instead of 16: about half the memory, and answers that are very nearly the same. */
export const SMALL_CONTEXT = ["-ctk", "q8_0", "-ctv", "q8_0"];

/** Ask llama.cpp itself how much memory the model takes at two sizes, then take the best context that fits. */
export async function measure(server: string, file: string, l: Layout, hw: Hardware, goal: Goal, limit = Infinity): Promise<number | null> {
  const real = await measured(server, file, l);
  return real && (rate(real, hw, goal, limit)?.context ?? null);
}
export async function measured(server: string, file: string, l: Layout): Promise<Layout | null> {
  const tool = path.join(path.dirname(server), `llama-fit-params${process.platform === "win32" ? ".exe" : ""}`);
  if (!fs.existsSync(tool)) return null;
  const at = async (c: number, more: string[] = []) => {
    const r = await run(tool, ["-m", file, "-c", String(c), "-np", "1", "-fitp", "on", ...more], 120_000);
    // One line per device: name, then model, context and working memory in MiB.
    const rows = r.code === 0 ? [...r.out.matchAll(/^\S+ (\d+) (\d+) (\d+)\s*$/gm)] : [];
    return rows.length ? rows.reduce((n, m) => ({ model: n.model + Number(m[1]), rest: n.rest + Number(m[2]) + Number(m[3]) }), { model: 0, rest: 0 }) : null;
  };
  const low = 8192, high = Math.min(l.context, 65536);
  if (high <= low) return null;
  const a = await at(low), b = await at(high), c = await at(low, SMALL_CONTEXT), d = await at(high, SMALL_CONTEXT);
  if (!a || !b) return null;
  const MiB = 1024 ** 2, perToken = Math.max(0, ((b.rest - a.rest) * MiB) / (high - low));
  const fixed = Math.max(0, a.rest * MiB - perToken * low - WORK); // windows and buffers beyond the usual
  return { ...l, resident: Math.max(l.resident, a.model * MiB - l.lazy) + fixed, perToken, window: 0, perTokenSmall: c && d && d.rest > c.rest ? ((d.rest - c.rest) * MiB) / (high - low) : undefined };
}
