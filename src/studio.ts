/**
 * Pictures and video, made on this computer by stable-diffusion.cpp, and 3D models by trellis.cpp (both MIT). Engines and
 * models are pinned by checksum and fetched once, when a model is chosen. They live in ~/.tokencode, away from the chat models: one of the files is a
 * language model that would otherwise show up in the model menu.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cardsHere } from "./cuda";
import { run } from "./hardware";
import { claim, fetchFile, room, type HubFile, type Progress } from "./hub";
import { active, startServer, stopServer } from "./launcher";
import { killTree } from "./shellcmd";
import { look, readGlb, writePng, type Solid } from "./view3d";

export const STUDIO = "Pictures, video, 3D";
const HF = "https://huggingface.co/";
/** An engine: two builds of it, and the program that is started. */
export interface Kit { of: string; dir: string; site: string; program: string; vulkan: HubFile[]; cuda: HubFile[] }
const SD: Kit = {
  of: "pictures and video", dir: "sd-master-1352-400a530", program: "sd-server", site: "https://github.com/leejet/stable-diffusion.cpp/releases/download/master-1352-400a530/",
  vulkan: [{ path: "sd-master-400a530-bin-win-vulkan-x64.zip", bytes: 23_999_917, sha256: "8deed846e8ca3d3aff009f64bbde37b23719b9484e8fd091382640bfecce694a" }],
  cuda: [
    { path: "sd-master-400a530-bin-win-cuda12-x64.zip", bytes: 469_140_199, sha256: "5418d1f04722f90dcbe6355371769899b677ada42e02af088ad62c6f86093b54" },
    { path: "cudart-sd-bin-win-cu12-x64.zip", bytes: 563_452_046, sha256: "fe20366827d357c00797eebb58244dddab7fd9a348d70090c3871004c320f38d" },
  ],
};
/** Its server is not used: every website may talk to it, and a job that runs cannot be stopped. */
export const SHAPES: Kit = {
  of: "3D models", dir: "trellis-0.9.1", program: "trellis-cli", site: "https://github.com/pwilkin/trellis.cpp/releases/download/v0.9.1/",
  vulkan: [{ path: "trellis-vulkan-windows-x64.zip", bytes: 15_323_312, sha256: "bbb13fc31c126c62c9bea7793532d71162e949d407cd0ccfe3594377760e9f07" }],
  cuda: [{ path: "trellis-cuda12-windows-x64.zip", bytes: 643_270_710, sha256: "0c2f63f29620535df40d91be3a6a03719bb14434c51b3c904b2f54163f25579e" }],
};

/** `flag` is how the engine is told about a file; `url` is a fixed revision. */
interface Part extends HubFile { flag: string; url: string }
export interface Maker { name: string; kind: "picture" | "video" | "3D"; kit: Kit; about: string; args: string[]; parts: Part[] }
const part = (flag: string, repo: string, rev: string, file: string, bytes: number, sha256: string): Part =>
  ({ flag, url: `${HF}${repo}/resolve/${rev}/${file}`, path: path.posix.basename(file), bytes, sha256 });

/** TRELLIS.2 and BiRefNet are MIT, DINOv3 has Meta's own licence. All in 4 bits, in a folder of their own, as the program looks for these names. */
const shape = (name: string, bytes: number, sha256: string): Part => {
  const p = part("", "ilintar/trellis2-gguf", "b351a711f70feb136c98297c501a69b28586e594", `q4/${name}.gguf`, bytes, sha256);
  return { ...p, path: `trellis2/${p.path}` };
};
/** The first two are Apache 2.0 and need no account. They draw in 4 and 3 steps, where others need 20 to 50. */
export const MAKERS: Maker[] = [
  { name: "FLUX.2 klein 4B", kind: "picture", kit: SD, about: "Pictures from text, and changes to a picture you attach.", args: [], parts: [
    part("--diffusion-model", "leejet/FLUX.2-klein-4B-GGUF", "3b1f5a9dc3abb32238b053aeb3d823c30afdacbd", "flux-2-klein-4b-Q4_0.gguf", 2_460_378_560, "d1023499ef3f2f82ff7c50e6778495195c1b6cc34835741778868428111f9ff4"),
    part("--llm", "unsloth/Qwen3-4B-GGUF", "22c9fc8a8c7700b76a1789366280a6a5a1ad1120", "Qwen3-4B-Q4_K_M.gguf", 2_497_281_312, "f6f851777709861056efcdad3af01da38b31223a3ba26e61a4f8bf3a2195813a"),
    part("--vae", "Comfy-Org/vae-text-encorder-for-flux-klein-4b", "5b3abca5c0dc1ecd4eaf3340868d09063fc1c965", "split_files/vae/flux2-vae.safetensors", 336_211_292, "868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3"),
  ] },
  { name: "FastWan 2.2 5B", kind: "video", kit: SD, about: "Short clips from text, or from a picture you attach.", args: [], parts: [
    part("--diffusion-model", "Green-Sky/FastWan2.2-TI2V-5B-FullAttn-GGUF", "3e8fe5537b1200654868aa24ea8d0f4012fb3a1e", "FastWan2.2-TI2V-5B-q6_k.gguf", 4_210_247_200, "416a87e30f2328dbefd7666ac90b395ead74f443748ff31c83483ac4ac6121cc"),
    part("--t5xxl", "city96/umt5-xxl-encoder-gguf", "b535255bee98c2b0a59ea7c0ae2dcd0c6657b3b7", "umt5-xxl-encoder-Q4_K_M.gguf", 3_655_145_312, "17cf97a5bbbc60a646d6105b832b6f657ce904a8a1ad970e4b59df0c67584a40"),
    part("--vae", "Comfy-Org/Wan_2.2_ComfyUI_Repackaged", "5df3a4a3ed0628002308022198249dbbbd045d09", "split_files/vae/wan2.2_vae.safetensors", 1_409_400_960, "e40321bd36b9709991dae2530eb4ac303dd168276980d3e9bc4b6e2b75fed156"),
  ] },
  { name: "TRELLIS.2 4B", kind: "3D", kit: SHAPES, about: "3D models with textures, from a picture you attach or from text.", args: [], parts: [
    shape("birefnet", 882_749_024, "10c5dd4dcac904cf81c9a16180eb66f167dd52ab55867f54a44567b0b2babbc1"),
    shape("dinov3", 172_662_976, "6473cf96fd275bf84f5cc0556975a2abaa10b641e4a07101dcad561df1917ef2"),
    shape("shape_dec", 845_423_552, "79a52ddfed3454f724683940c11cfbfcf76c427ab3b7fdeb4c3cfc6d26647de4"),
    shape("shape_flow_1024", 730_520_576, "54e49e3408b9f77bdc85c3f5a400a58a1d9fc091e111986eda7caeaea621b305"),
    shape("shape_flow_512", 730_520_576, "de7b87a92280035258c94314258e3b8314de39e5f001eac1ada0b4087785fb63"),
    shape("ss_dec", 147_379_392, "2790b5eecb261cc877d9bf175ce2bd6dd48cd65be8c042c5f5bc023dfca01cf7"),
    shape("ss_flow", 730_496_672, "a43c6393ee4a763a03e382de750d4f62752bacf969940442fd856230e62b88c2"),
    shape("tex_dec", 845_414_272, "20b208e402db907c6800dd4ad486a0d6e927e4511a6ff87fb51049794988927b"),
    shape("tex_flow_1024", 730_548_224, "028d3be82075f8a4d8b4bd08985e1215ac3783ed332dbf7e8fd6535fcdd3d5a8"),
    shape("tex_flow_512", 730_548_224, "fff7bca6418ad607b8b9ff24034ff63f591d0a9b72f308960bffd6f5cd17390b"),
  ] },
];
export const maker = (name: string) => MAKERS.find((m) => m.name === name);

// ---- what is here

const home = () => process.env.TOKENCODE_HOME ?? path.join(os.homedir(), ".tokencode");
const win = process.platform === "win32" && process.arch === "x64";
const folder = () => path.join(home(), "studio");
const size = (f: string) => { try { return fs.statSync(f).size; } catch { return 0; } };
const at = (p: HubFile) => path.join(folder(), p.path);
const engineDir = (kit: Kit, cuda: boolean) => path.join(home(), `${kit.dir}-${cuda ? "cuda" : "vulkan"}`);
/** The fetched engine. Elsewhere than on Windows, one that is installed already. */
export function engine(kit = SD): string | null {
  for (const cuda of [true, false]) { const dir = engineDir(kit, cuda), f = path.join(dir, `${kit.program}.exe`); if (fs.existsSync(path.join(dir, ".tokencode-ready")) && fs.existsSync(f)) return f; }
  return win ? null : Bun.which(kit.program);
}
export const available = (m?: Maker) => win || !!engine(m?.kit);
export const installed = (m: Maker) => m.parts.every((p) => size(at(p)) === p.bytes);
/** Bytes still to fetch for the model itself. */
export const missing = (m: Maker) => m.parts.reduce((n, p) => n + (size(at(p)) === p.bytes ? 0 : p.bytes), 0);

/** Its CUDA build covers the GTX 1000 to the RTX 50 series. */
const suits = async () => win && (await cardsHere()).some((g) => Number(g.arch) >= 6.1 && parseInt(g.driver ?? "") >= 551);
/** The same with the engine, if that is not here yet. */
export const toFetch = async (m: Maker) => missing(m) + (engine(m.kit) ? 0 : ((await suits()) ? m.kit.cuda : m.kit.vulkan).reduce((n, f) => n + f.bytes, 0));

// ---- fetching

export async function unpack(cuda: boolean, to: string, p: Progress, signal: AbortSignal, start = true, kit = SD): Promise<void> {
  const parts = cuda ? kit.cuda : kit.vulkan, dir = engineDir(kit, cuda);
  for (const f of parts) await fetchFile(kit.site + f.path, f, path.join(to, f.path), p, signal);
  p.state = "setup";
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  try {
    for (const f of parts) {
      const r = await run(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-xf", path.join(to, f.path), "-C", dir], 300_000);
      if (r.code !== 0) throw new Error(`The engine for ${kit.of} could not be unpacked. ${r.out.trim().slice(-300)}`);
    }
    if (start) { // without NVIDIA's driver the CUDA build ends at once and says nothing
      const r = await run(path.join(dir, `${kit.program}.exe`), [kit === SD ? "--list-devices" : "--help"], 120_000); // the one for 3D cannot list cards
      if (r.code !== 0 || (cuda && kit === SD && !/^CUDA\d+\t/m.test(r.out))) throw new Error(`The engine for ${kit.of} does not start. ${r.out.trim().slice(-300) || "Microsoft's Visual C++ runtime may be missing: https://aka.ms/vs/17/release/vc_redist.x64.exe"}`);
    }
    if (signal.aborted) throw new Error("cancelled");
    fs.writeFileSync(path.join(dir, ".tokencode-ready"), kit.dir);
  } catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; }
}

/** The engine first, as it is what can fail, then the model. Interrupted downloads continue where they stopped. */
export async function install(m: Maker, p: Progress, signal: AbortSignal): Promise<void> {
  const { kit } = m, to = path.join(home(), "sd-download");
  for (const f of m.parts) fs.mkdirSync(path.dirname(at(f)), { recursive: true });
  fs.mkdirSync(to, { recursive: true });
  const one = claim(folder());
  try {
    const two = claim(to);
    try {
      const cuda = !engine(kit) && (await suits()), parts = engine(kit) ? [] : cuda ? kit.cuda : kit.vulkan, bytes = parts.reduce((n, f) => n + f.bytes, 0);
      const partly = m.parts.reduce((n, f) => n + (size(at(f)) === f.bytes ? 0 : size(`${at(f)}.part`)), 0);
      p.total = bytes + m.parts.reduce((n, f) => n + f.bytes, 0);
      room(folder(), bytes * 3 + missing(m) - partly);
      if (parts.length) {
        p.name = `the engine for ${kit.of}`;
        const before = p.done;
        try { await unpack(cuda, to, p, signal, true, kit); } catch (e) {
          if (!cuda || signal.aborted) throw e;
          p.done = before; // the CUDA build does not run here; Vulkan works on any card
          p.total += kit.vulkan[0]!.bytes - bytes;
          await unpack(false, to, p, signal, true, kit);
        }
        fs.rmSync(to, { recursive: true, force: true });
      }
      p.name = m.name;
      for (const f of m.parts) await fetchFile(f.url, f, at(f), p, signal);
    } finally { two(); }
  } finally { one(); }
}

// ---- making

export const PORT = 8739;
const BASE = `http://127.0.0.1:${PORT}`;
/** What goes on the card and what waits in memory is worked out by the engine itself, from what is free. */
export const command = (server: string, m: Maker) => [server, ...m.parts.flatMap((p) => [p.flag, at(p)]), "--listen-port", String(PORT), "--no-media-view", "--output-dir", path.join(home(), "studio", "out"), ...m.args];
let resting: Maker | null = null;
/** The model that gets the next message, if it is one of these. One for 3D has no server: its program runs only while it makes something. */
export const loaded = () => { const run = active(); return run ? (run.engine === STUDIO ? maker(run.profile) : undefined) : resting ?? undefined; };
export const leave = () => void (resting = null);
export async function load(m: Maker, signal: AbortSignal, status?: (text: string) => void): Promise<void> {
  const server = engine(m.kit);
  if (!server) throw new Error(`The engine for ${m.kit.of} is not installed. Download the model again from the model menu.`);
  if (m.kind === "3D") { await stopServer(); resting = m; return; }
  resting = null;
  await startServer({ engine: STUDIO, profile: m.name, base: `${BASE}/v1`, command: command(server, m), signal, status });
}

export interface Wish { width: number; height: number; seconds: number; seed: number }
/** Width and height of a PNG or JPEG in a data URL. */
export function shapeOf(url: string): { width: number; height: number } | undefined {
  const b = Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.length < 4 || b.readUInt16BE(0) !== 0xffd8) return undefined;
  for (let p = 2; p + 9 < b.length && b[p] === 0xff; p += 2 + b.readUInt16BE(p + 2)) if (b[p + 1]! >= 0xc0 && b[p + 1]! <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(b[p + 1]!)) return { width: b.readUInt16BE(p + 7), height: b.readUInt16BE(p + 5) };
  return undefined;
}
/** Shape and length from the words of the request, or else the shape of the picture it starts from. Without any, a square picture or three seconds of wide video. */
export function wish(text: string, kind: Maker["kind"], from?: { width: number; height: number }): Wish {
  const t = text.toLowerCase(), video = kind === "video", step = video ? 32 : 16;
  const size = /\b(\d{3,4})\s?[x×]\s?(\d{3,4})\b/.exec(t), tall = /\b(portrait|vertical|tall|phone wallpaper|tiktok|shorts?|reels?|9:16)\b/.test(t), wide = /\b(landscape|widescreen|wide|horizontal|banner|wallpaper|youtube|thumbnail|16:9)\b/.test(t);
  let [width, height] = video ? (tall ? [480, 832] : [832, 480]) : tall ? [832, 1216] : wide ? [1216, 832] : [1024, 1024];
  const like = size ? { width: Number(size[1]), height: Number(size[2]) } : tall || wide ? undefined : from;
  if (like && like.width > 0 && like.height > 0) { // a small video is a bad one: the model knows one size
    const area = like.width * like.height, k = Math.sqrt((video ? 832 * 480 : size ? Math.min(area, 1536 * 1536) : 1024 * 1024) / area);
    [width, height] = [like.width, like.height].map((n) => Math.min(2048, Math.max(256, Math.floor((n * k) / step + 0.01) * step))) as [number, number];
  }
  const s = /\b(\d{1,2})[\s-]?(s|secs?|seconds?)\b/.exec(t), seed = /\bseed\s*[:=]?\s*(\d{1,9})\b/.exec(t);
  return { width: width!, height: height!, seconds: Math.min(5, Math.max(1, s ? Number(s[1]) : 3)), seed: seed ? Number(seed[1]) : Math.floor(Math.random() * 1e9) };
}
/** Does this ask for a change to the picture made before, instead of a new one? */
export const isChange = (text: string) => /^\s*(ok(ay)?,?\s+|now,?\s+|and\s+|please\s+|then\s+)*(make (it|him|her|them|the|this|that)|change|add|remove|replace|turn (it|this|that|the)|give (it|him|her|them)|put|same\b|without|animate (it|this|that)|erase|recolou?r)\b/i.test(text);

const FPS = 16;
export function request(m: Maker, prompt: string, w: Wish, pictures: string[]): { path: string; body: object } {
  const common = { prompt, width: w.width, height: w.height, seed: w.seed };
  if (m.kind === "picture") return { path: "/sdcpp/v1/img_gen", body: { ...common, ref_images: pictures, sample_params: { sample_steps: 4, sample_method: "euler", guidance: { txt_cfg: 1 } }, output_format: "png" } };
  return { path: "/sdcpp/v1/vid_gen", body: { ...common, init_image: pictures[0] ?? null, video_frames: w.seconds * FPS + 1, fps: FPS, // FastWan is trained for exactly these three steps
    sample_params: { sample_method: "lcm", sample_steps: 3, custom_sigmas: [1, 0.757, 0.522, 0], guidance: { txt_cfg: 1 } }, vae_tiling_params: { enabled: true, tile_size_w: 256, tile_size_h: 256 }, output_format: "avi" } };
}

const DOING: Record<string, string> = { queued: "Waiting", waiting: "Waiting", loading: "Loading the model", preparing: "Getting ready", conditioning: "Reading your text", vae_encode: "Looking at the picture", vae_decode: "Developing", tiling: "Developing", encoding: "Saving" };
/** One line on what goes on, and how far it is. */
export function doing(kind: Maker["kind"], g: any): { text: string; part?: number } {
  if (g?.stage === "sampling") return { text: `${kind === "video" ? "Filming" : "Drawing"}, step ${Math.min((g.completed ?? 0) + 1, g.total ?? 1)} of ${g.total ?? "?"}`, part: g.total ? (g.completed ?? 0) / g.total : undefined };
  return { text: DOING[g?.stage] ?? "Working", part: ["vae_decode", "tiling", "loading"].includes(g?.stage) && g.total > 1 ? g.completed / g.total : undefined };
}

export const gallery = () => path.join(process.env.TOKENCODE_HOME ?? path.join(os.homedir(), "Pictures"), "tokencode");
/** The file behind a name the page asks for: only plain names, only from the gallery. */
export function made(name: string): string | null {
  return /^[\w-]+\.(png|avi|webm|glb)$/.test(name) && fs.existsSync(path.join(gallery(), name)) ? path.join(gallery(), name) : null;
}
/** Open its folder, with the file selected where the system can do that. */
export function show(file: string): void {
  const cmd = process.platform === "win32" ? ["explorer.exe", `/select,${file}`] : [process.platform === "darwin" ? "open" : "xdg-open", path.dirname(file)];
  try { spawn(cmd[0]!, cmd.slice(1), { detached: true, stdio: "ignore", windowsVerbatimArguments: false }).on("error", () => {}).unref(); } catch { /* no file manager */ }
}
function keep(data: Buffer, prompt: string, ext: string): string {
  const words = prompt.toLowerCase().normalize("NFD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "untitled";
  const day = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  fs.mkdirSync(gallery(), { recursive: true });
  const name = `${day}-${words}.${ext}`;
  fs.writeFileSync(path.join(gallery(), name), data);
  return name;
}

export interface Made { file: string; seconds: number; seed: number }
export async function make(m: Maker, prompt: string, w: Wish, pictures: string[], signal: AbortSignal, tell: (text: string, part?: number) => void, base = BASE, web = false): Promise<Made> {
  const start = Date.now(), ask = request(m, prompt, w, pictures);
  const call = async (url: string, body?: object) => {
    const r = await fetch(base + url, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) } : { signal: AbortSignal.timeout(60_000) });
    const j: any = await r.json().catch(() => null);
    if (!r.ok) throw new Error(`The engine refused: ${j?.error?.message ?? j?.message ?? j?.error ?? `HTTP ${r.status}`}`);
    return j;
  };
  // The app plays AVI by itself; a browser does not, so a clip for a project is WebM if this build of the engine can write it.
  const film = m.kind === "video" && web && (await call("/sdcpp/v1/capabilities").catch(() => null))?.output_formats_by_mode?.vid_gen?.includes("webm") ? "webm" : "avi";
  const job = await call(ask.path, film === "webm" ? { ...ask.body, output_format: film } : ask.body);
  let asked = false;
  for (;;) {
    if (signal.aborted && !asked) { asked = true; tell("Stopping"); await call(`/sdcpp/v1/jobs/${job.id}/cancel`, {}).catch(() => {}); }
    const s = await call(`/sdcpp/v1/jobs/${job.id}`);
    if (s.status === "completed" && !asked) {
      const data = s.result?.b64_json ?? s.result?.images?.[0]?.b64_json;
      if (!data) throw new Error("The engine returned nothing.");
      return { file: keep(Buffer.from(data, "base64"), prompt, m.kind === "video" ? film : "png"), seconds: (Date.now() - start) / 1000, seed: w.seed };
    }
    if (["completed", "cancelled"].includes(s.status)) throw new Error("Stopped.");
    if (s.status === "failed") throw new Error(`The ${m.kind} could not be made: ${s.error?.message ?? "unknown reason"}. If memory ran out, close other programs or ask for a smaller size${m.kind === "video" ? " or fewer seconds" : ""}.`);
    if (!asked) { const d = doing(m.kind, s.progress); tell(d.text, d.part); }
    await Bun.sleep(400);
  }
}

// ---- 3D

/** What the picture must look like, as the engine needs one thing that is whole in view. */
export const forShape = (text: string) => `${text.replace(/\b(a |an |the )?3-?d[ -](model|object|file|mesh) of /gi, "")}. One single object, whole and in the middle, seen from the front and slightly from above, soft even light, plain light grey background, no shadow, no text`;
const STAGES = ["Cutting it out", "Looking at the picture", "Finding the rough shape", "Working out the shape", "Building the surface", "Working out the colours", "Putting the model together"];
/** One line of the engine, as what goes on. The steps within a stage come as "[flow] [###...] 3/12". */
export function stage(line: string, before: { at: number }): { text: string; part?: number } | null {
  const s = /\[([1-7])\/[67]\]/.exec(line);
  if (s) { before.at = Number(s[1]); return { text: STAGES[before.at - 1]! }; }
  const n = /\[flow\] \[[#.]*\]\s*(\d+)\/(\d+)/.exec(line);
  return n && before.at ? { text: `${STAGES[before.at - 1]}, step ${Math.min(Number(n[1]) + 1, Number(n[2]))} of ${n[2]}`, part: Number(n[1]) / Number(n[2]) } : null;
}
/** 512 is what fits on a card with 8 GB. Textures as PNG, as few programs read WebP in a GLB. Paths are relative, as the engine may not read a home folder with letters beyond ASCII. */
export const shapeCommand = (program: string, from: string, to: string, seed: number, fine: boolean) => [program, from, to, "--models", "studio/trellis2", "--seed", String(seed), "--res", fine ? "1024" : "512", "--webp", "off", "--require-gpu"];
export const wantsFine = (text: string) => /\b(high(ly|est)?[ -](detail(ed)?|quality|res(olution)?)|very detailed|1024)\b/i.test(text);

/** A 3D model from a picture. The engine runs for this one job, so stopping it is ending it. */
export async function sculpt(m: Maker, picture: string, text: string, seed: number, signal: AbortSignal, tell: (text: string, part?: number) => void, program = engine(m.kit)): Promise<Made> {
  if (!program) throw new Error(`The engine for ${m.kit.of} is not installed. Download the model again from the model menu.`);
  const start = Date.now(), dir = path.join(home(), "studio", "out"), from = /^data:image\/(png|jpeg);base64,/.exec(picture);
  if (!from) throw new Error("3D models are made from a PNG or JPEG picture.");
  fs.mkdirSync(dir, { recursive: true });
  const given = `studio/out/shape.${from[1] === "png" ? "png" : "jpg"}`, out = "studio/out/shape.glb";
  fs.rmSync(path.join(home(), out), { force: true });
  fs.writeFileSync(path.join(home(), given), Buffer.from(picture.slice(from[0].length), "base64"));
  const [cmd, ...args] = shapeCommand(program, given, out, seed, wantsFine(text));
  const child = spawn(cmd!, args, { cwd: home(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
  const end = () => killTree(child, "SIGKILL"), before = { at: 0 };
  let said = "", line = "";
  const hear = (b: Buffer) => {
    said = (said + b).slice(-60_000);
    const lines = (line + b).split(/[\r\n]/);
    line = lines.pop()!.slice(-2000);
    if (!signal.aborted) for (const l of lines) { const d = stage(l, before); if (d) tell(d.text, d.part); }
  };
  child.stdout.on("data", hear);
  child.stderr.on("data", hear);
  process.on("exit", end);
  signal.addEventListener("abort", end);
  if (signal.aborted) end();
  try {
    const code = await new Promise<number | null>((done, fail) => { child.on("error", fail); child.on("close", done); });
    if (signal.aborted) throw new Error("Stopped.");
    if (code !== 0 || !size(path.join(home(), out))) {
      const log = path.join(home(), "studio", "last-3d.txt");
      fs.writeFileSync(log, `${[path.basename(cmd!), ...args].join(" ")}\nended with ${code}\n\n${said}`);
      const why = said.trim().split(/[\r\n]+/).filter((l) => /\[trellis\]|fail|error|memory/i.test(l)).pop() ?? said.trim().slice(-300);
      throw new Error(`The 3D model could not be made: ${why.replace(/^\[trellis\]\s*/, "") || "the engine ended and said nothing"}. If memory ran out, close other programs. All it said is in ${log}.`);
    }
    return { file: keep(fs.readFileSync(path.join(home(), out)), text, "glb"), seconds: (Date.now() - start) / 1000, seed };
  } finally {
    process.off("exit", end);
    signal.removeEventListener("abort", end);
    for (const f of [given, out]) fs.rmSync(path.join(home(), f), { force: true });
  }
}

let shown: { file: string; solid: Solid } | null = null;
/** A 3D model as a picture from any side. The last one stays in memory, as it is turned with many of these. */
export function seen(file: string, turn: number, tilt: number, size: number, fine: boolean): Buffer {
  if (shown?.file !== file) shown = { file, solid: readGlb(fs.readFileSync(file)) };
  return writePng(look(shown.solid, turn, tilt, size, fine));
}
export const about = (name: string): string => {
  const b = fs.readFileSync(made(name)!), faces = readGlb(b).faces.length / 3;
  return `${faces.toLocaleString("en-US")} faces, ${(b.length / 1e6).toFixed(1)} MB`;
};
export const sizeOf = (name: string) => readGlb(fs.readFileSync(made(name)!)).size.map((n) => n.toFixed(2)).join(" x ");
