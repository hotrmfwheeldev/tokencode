/**
 * The llama.cpp that runs Dory 2.0. No llama.cpp release can (pull request 32766), so this is a build of the revision
 * NVIDIA's model card names, made by `.github/workflows/dory-engine.yml`. It is pinned, goes into ~/.tokencode, and runs
 * only Dory 2.0, and only while the llama.cpp in use cannot.
 */
import fs from "node:fs";
import path from "node:path";
import { run } from "./hardware";
import { claim, fetchFile, room, supports, type HubFile, type Progress } from "./hub";
import { doryDir, doryReady, doryServer, DORY_VERSION, isDory } from "./models";

const PART: HubFile = { path: `llama-dory-${DORY_VERSION}-win-vulkan-x64.zip`, bytes: 28_528_044, sha256: "f2d19152f833b56cb5dd66a274dbf144caf0c2b1558e0053693665819cdf1831" };
const URL = `https://github.com/hotrmfwheeldev/tokencode/releases/download/dory-engine-${DORY_VERSION}/${PART.path}`;
export const SIZE = PART.bytes;
const available = () => process.platform === "win32" && process.arch === "x64";

/** Which llama.cpp runs this file: the usual one, unless it is Dory 2.0 and the usual one cannot. */
export const serverFor = (server: string, file: string) => (isDory(file) && supports(server, "dory2") === false ? doryServer() ?? server : server);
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
    await fetchFile(URL, PART, zip, p, signal);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const r = await run(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-xf", zip, "-C", dir], 120_000);
    if (r.code !== 0) throw new Error(`The engine for Dory 2.0 could not be unpacked. ${r.out.trim().slice(-300)}`);
    const t = await run(path.join(dir, "llama-server.exe"), ["--list-devices"], 60_000);
    if (t.code !== 0) throw new Error(`The engine for Dory 2.0 does not start. ${t.out.trim().slice(-300)}`);
    if (signal.aborted) throw new Error("cancelled");
    fs.writeFileSync(doryReady(), DORY_VERSION);
    fs.rmSync(kit, { recursive: true, force: true });
    return doryServer()!;
  } catch (e) {
    if (!doryServer()) fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  } finally { release(); }
}
