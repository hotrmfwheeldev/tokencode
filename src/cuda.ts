/**
 * NVIDIA's own build of llama.cpp. The installer ships the Vulkan build, which runs on any card. On NVIDIA cards
 * the CUDA build can look up and copy experts on the card itself, so it is fetched when speed is optimized.
 * It is pinned, goes into ~/.tokencode, and is used only after it has found the card.
 */
import fs from "node:fs";
import path from "node:path";
import { parseNvidia, run, type Gpu } from "./hardware";
import { claim, fetchFile, room, type HubFile, type Progress } from "./hub";
import { bundledServer, CUDA_VERSION, cudaDir, cudaReady, cudaServer } from "./models";

export const SITE = `https://github.com/ggml-org/llama.cpp/releases/download/${CUDA_VERSION}/`;
export const PARTS: HubFile[] = [
  { path: `llama-${CUDA_VERSION}-bin-win-cuda-12.4-x64.zip`, bytes: 393_075_793, sha256: "c68c41eb99becff861cc4d0022fdfcf879ce3b69235057c1f1df6b2503c9e539" },
  { path: "cudart-llama-bin-win-cuda-12.4-x64.zip", bytes: 391_443_627, sha256: "8c79a9b226de4b3cacfd1f83d24f962d0773be79f1e7b75c6af4ded7e32ae1d6" },
];
export const SIZE = PARTS.reduce((n, p) => n + p.bytes, 0);

/** CUDA 12.4 covers cards from the GTX 900 to the RTX 40 series. RTX 50 cards have Basalt. */
export const suits = (cards: Gpu[]) => cards.some((g) => Number(g.arch) >= 5 && Number(g.arch) < 12 && parseInt(g.driver ?? "") >= 551);

let cards: Promise<Gpu[]> | null = null;
/** NVIDIA cards, as their driver lists them. */
export async function cardsHere(): Promise<Gpu[]> {
  if (process.platform !== "win32" || process.arch !== "x64") return [];
  return (cards ??= run("nvidia-smi", ["--query-gpu=index,name,memory.total,driver_version,compute_cap", "--format=csv,noheader,nounits"], 15_000).then((r) => (r.code === 0 ? parseNvidia(r.out) : [])));
}
/** Is there one that the CUDA builds run on? */
export const hasCard = async () => suits(await cardsHere());
/** Should it be fetched? Only in place of the bundled build: a llama.cpp you chose yourself stays. */
export async function missing(server: string | null): Promise<boolean> {
  if (!server || cudaServer() || path.resolve(server) !== path.resolve(bundledServer())) return false;
  return hasCard();
}

/** Download, check, unpack, and ask it for the card. Throws and leaves nothing in use when any of that fails. */
export async function install(signal: AbortSignal, progress: (text: string) => void, needsCard = true): Promise<string> {
  const dir = cudaDir(), kit = path.join(path.dirname(dir), "llama-cuda-download");
  fs.mkdirSync(kit, { recursive: true });
  const release = claim(kit), p: Progress = { name: "", state: "downloading", done: 0, total: SIZE, perSecond: 0 };
  const show = () => progress(p.state === "checking" ? "Checking the faster engine for NVIDIA cards" : `Downloading the faster engine for NVIDIA cards: ${Math.floor(p.done / 1e6)} of ${Math.round(SIZE / 1e6)} MB`);
  const timer = setInterval(show, 1000);
  try {
    const have = (f: string) => Math.max(...[f, `${f}.part`].map((x) => { try { return fs.statSync(x).size; } catch { return 0; } }));
    room(kit, PARTS.reduce((n, f) => n - have(path.join(kit, f.path)), SIZE + 1_500_000_000)); // unpacked size
    for (const f of PARTS) await fetchFile(SITE + f.path, f, path.join(kit, f.path), p, signal);
    clearInterval(timer);
    progress("Setting up the faster engine");
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    for (const f of PARTS) {
      // Windows has shipped this tar since 2018. It reads zip files.
      const r = await run(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-xf", path.join(kit, f.path), "-C", dir], 300_000);
      if (r.code !== 0) throw new Error(`The faster engine could not be unpacked. ${r.out.trim().slice(-300)}`);
    }
    const r = await run(path.join(dir, "llama-server.exe"), ["--list-devices"], 120_000);
    if (r.code !== 0 || (needsCard && !/^\s+CUDA\d+: /m.test(r.out))) throw new Error(`The faster engine did not find the graphics card. ${r.out.trim().slice(-300)}`);
    if (signal.aborted) throw new Error("Stopped.");
    fs.writeFileSync(cudaReady(), CUDA_VERSION);
    fs.rmSync(kit, { recursive: true, force: true });
    return cudaServer()!;
  } catch (e) {
    if (!cudaServer()) fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  } finally {
    clearInterval(timer);
    release();
  }
}
