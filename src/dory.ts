/**
 * The llama.cpp that runs Dory 2.0. No llama.cpp release can (pull request 32766), so this is a build of the revision
 * NVIDIA's model card names, made by `.github/workflows/dory-engine.yml`. It is pinned, goes into ~/.tokencode, and runs
 * only Dory 2.0, and only while the llama.cpp in use cannot.
 */
import fs from "node:fs";
import path from "node:path";
import { hasCard, PARTS, SITE } from "./cuda";
import { run } from "./hardware";
import { claim, fetchFile, room, supports, type HubFile, type Progress } from "./hub";
import { cudaDir, cudaServer, doryCudaDir, doryCudaServer, doryDir, doryReady, doryServer, DORY_VERSION, isDory } from "./models";

const PART: HubFile = { path: `llama-dory-${DORY_VERSION}-win-vulkan-x64.zip`, bytes: 28_528_209, sha256: "c27e858657e528510d4acfb658f00eb9ed15f141eaae59a2653f42df746d68ac" };
const HOME = `https://github.com/hotrmfwheeldev/tokencode/releases/download/dory-engine-${DORY_VERSION}/`;
export const SIZE = PART.bytes;
const available = () => process.platform === "win32" && process.arch === "x64";

/** Which llama.cpp runs this file: the usual one, unless it is Dory 2.0 and the usual one cannot. CUDA first: Dory is 4,500 small operations per token, which CUDA replays as one. */
export const serverFor = (server: string, file: string) => (isDory(file) && supports(server, "dory2") === false ? doryCudaServer() ?? doryServer() ?? server : server);
/** Must the engine be fetched first? */
export const missing = (server: string | null, arch = "dory2") => arch === "dory2" && available() && !doryServer() && supports(server, arch) === false;
/** Can a model of this type run here, if need be after fetching the engine? null: cannot tell. */
export const runs = (server: string | null, arch: string) => (arch === "dory2" && (doryServer() || available()) ? true : supports(server, arch));

/** Download, check, unpack, and start it once. Throws and leaves nothing in use when any of that fails. */
export async function install(signal: AbortSignal, status?: (text: string) => void, p: Progress = { name: "", state: "downloading", done: 0, total: SIZE, perSecond: 0 }): Promise<string> {
  const dir = doryDir(), kit = path.join(path.dirname(dir), "llama-dory-download"), zip = path.join(kit, PART.path);
  fs.mkdirSync(kit, { recursive: true });
  const release = claim(kit);
  status?.(`Downloading the engine for Dory 2.0 (${Math.round(SIZE / 1e6)} MB). This happens once.`);
  try {
    room(kit, PART.bytes * 4); // unpacked size
    await fetchFile(HOME + PART.path, PART, zip, p, signal);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const r = await run(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-xf", zip, "-C", dir], 120_000);
    if (r.code !== 0) throw new Error(`The engine for Dory 2.0 could not be unpacked. ${r.out.trim().slice(-300)}`);
    const t = await run(path.join(dir, "llama-server.exe"), ["--list-devices"], 60_000);
    if (t.code !== 0) throw new Error(`The engine for Dory 2.0 does not start. ${t.out.trim().slice(-300)}`);
    if (signal.aborted) throw new Error("cancelled");
    fs.writeFileSync(doryReady(), DORY_VERSION);
    for (const d of fs.readdirSync(path.dirname(dir))) if (/^llama-dory-[0-9a-f]{9}(-\d+)?(-cuda)?$/.test(d) && !d.startsWith(path.basename(dir))) fs.rmSync(path.join(path.dirname(dir), d), { recursive: true, force: true }); // older builds
    fs.rmSync(kit, { recursive: true, force: true });
    return doryServer()!;
  } catch (e) {
    if (!doryServer()) fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  } finally { release(); }
}

// ---- NVIDIA cards

/** ggml-cuda.dll for the engine above. What it needs from NVIDIA is the same as for the usual CUDA build. */
const CUDA: HubFile = { path: "llama-dory-c7a200958-win-cuda-12.4-x64.zip", bytes: 162_912_578, sha256: "6ea736545b83a84aa4360866680241ba37d2d1fefdb2abbe394e780fc0868b2a" };
export const cudaBuilt = CUDA.bytes > 0;
const runtime = () => PARTS.find((p) => p.path.startsWith("cudart"))!;
const isRuntime = (f: string) => /^(cudart|cublas|cublasLt)64_.+\.dll$/i.test(f);
/** Bytes to fetch; 0 when it is there, or of no use here. */
export const cudaSize = async (server: string | null) => (CUDA.bytes && server && server === doryServer() && !doryCudaServer() && (await hasCard()) ? CUDA.bytes + (cudaServer() ? 0 : runtime().bytes) : 0);

/** A copy of the engine with CUDA in place of Vulkan. With both, llama.cpp would take one card for two. */
export async function installCuda(signal: AbortSignal, progress: (text: string) => void, needsCard = true): Promise<string> {
  const from = doryDir(), dir = doryCudaDir(), kit = path.join(path.dirname(dir), "llama-dory-cuda-download"), have = cudaServer() ? cudaDir() : null;
  if (!doryServer()) throw new Error("The engine for Dory 2.0 is not there.");
  const parts = [CUDA, ...(have ? [] : [runtime()])], total = parts.reduce((n, f) => n + f.bytes, 0);
  fs.mkdirSync(kit, { recursive: true });
  const release = claim(kit), p: Progress = { name: "", state: "downloading", done: 0, total, perSecond: 0 };
  const timer = setInterval(() => progress(`Downloading Dory's faster engine for NVIDIA cards: ${Math.floor(p.done / 1e6)} of ${Math.round(total / 1e6)} MB`), 1000);
  try {
    room(kit, total * 3);
    for (const f of parts) await fetchFile((f === CUDA ? HOME.replace(DORY_VERSION, "c7a200958") : SITE) + f.path, f, path.join(kit, f.path), p, signal);
    clearInterval(timer);
    progress("Setting up Dory's faster engine");
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    for (const f of fs.readdirSync(from)) if (!/^ggml-vulkan|^\.tokencode/i.test(f)) fs.copyFileSync(path.join(from, f), path.join(dir, f));
    if (have) for (const f of fs.readdirSync(have).filter(isRuntime)) fs.copyFileSync(path.join(have, f), path.join(dir, f));
    for (const f of parts) {
      const r = await run(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-xf", path.join(kit, f.path), "-C", dir], 300_000);
      if (r.code !== 0) throw new Error(`Dory's faster engine could not be unpacked. ${r.out.trim().slice(-300)}`);
    }
    const r = await run(path.join(dir, "llama-server.exe"), ["--list-devices"], 120_000);
    if (r.code !== 0 || (needsCard && !/^\s+CUDA\d+: /m.test(r.out))) throw new Error(`Dory's faster engine did not find the graphics card. ${r.out.trim().slice(-300)}`);
    if (signal.aborted) throw new Error("Stopped.");
    fs.writeFileSync(path.join(dir, ".tokencode-ready"), DORY_VERSION);
    fs.rmSync(kit, { recursive: true, force: true });
    return doryCudaServer()!;
  } catch (e) {
    if (!doryCudaServer()) fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  } finally {
    clearInterval(timer);
    release();
  }
}
