// Run on Windows before a release: both engines for pictures and video download, unpack and start. There is no card there.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
process.env.TOKENCODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode studio "));
const studio = await import("../src/studio");
const kit = path.join(process.env.TOKENCODE_HOME, "kit"), p = { name: "", state: "downloading" as const, done: 0, total: 0, perSecond: 0 }, signal = new AbortController().signal;
fs.mkdirSync(kit);
if (!studio.available() || studio.engine()) throw new Error("should be offered, and not be there yet");
await studio.unpack(false, kit, p, signal);
const plain = studio.engine();
if (!plain || !/vulkan/.test(plain)) throw new Error("the Vulkan engine is not in use");
console.log("ok: set up at", plain);
let refused = false;
try { await studio.unpack(true, kit, p, signal); } catch (e: any) { refused = true; console.log("ok: refused without a card:", e.message.slice(0, 120)); }
if (!refused || studio.engine() !== plain) throw new Error("a build that finds no card must not be used");
await studio.unpack(true, kit, p, signal, false);
if (!/cuda/.test(studio.engine() ?? "")) throw new Error("the CUDA engine is not in use");
console.log("ok: set up at", studio.engine());
// Started without models it must say what is missing, not fail to load a library.
const r = Bun.spawnSync([plain, "--listen-port", "8739"], { timeout: 20_000 });
console.log("without a model:", (r.stdout.toString() + r.stderr.toString()).trim().slice(-200));
fs.rmSync(process.env.TOKENCODE_HOME, { recursive: true, force: true });
process.exit(0);
