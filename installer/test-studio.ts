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
// It cannot start here, so this checks that NVIDIA's driver is all that is missing.
await studio.unpack(true, kit, p, signal, false);
if (!/cuda/.test(studio.engine() ?? "")) throw new Error("the CUDA engine is not in use");
/** The DLLs that a Windows program or library asks for when it is loaded. */
function imports(file: string): string[] {
  const b = fs.readFileSync(file), pe = b.readUInt32LE(60), sections = pe + 24 + b.readUInt16LE(pe + 20), text = (at: number) => b.toString("latin1", at, b.indexOf(0, at));
  const at = (rva: number) => { for (let i = 0; i < b.readUInt16LE(pe + 6); i++) { const s = sections + i * 40, from = b.readUInt32LE(s + 12); if (rva >= from && rva < from + b.readUInt32LE(s + 16)) return rva - from + b.readUInt32LE(s + 20); } throw new Error("unreadable: " + file); };
  const out: string[] = [];
  for (let p = at(b.readUInt32LE(pe + 24 + 112 + 8)); b.readUInt32LE(p + 12); p += 20) out.push(text(at(b.readUInt32LE(p + 12))));
  return out;
}
const dir = path.dirname(studio.engine()!), asked = new Set(fs.readdirSync(dir).filter((f) => /^(sd-server\.exe|(ggml|stable).*\.dll)$/.test(f)).flatMap((f) => imports(path.join(dir, f))));
const gone = [...asked].filter((f) => !/^api-ms-/i.test(f) && !fs.existsSync(path.join(dir, f)) && !fs.existsSync(path.join(process.env.SystemRoot!, "System32", f)));
if (!asked.has("nvcuda.dll") || gone.some((f) => f !== "nvcuda.dll")) throw new Error(`missing: ${gone.join(", ")}`);
console.log(`ok: ${asked.size} libraries are asked for, and only NVIDIA's driver is not here`);
console.log("ok: set up at", studio.engine());
// Started without models it must say what is missing, not fail to load a library.
const r = Bun.spawnSync([plain, "--listen-port", "8739"], { timeout: 20_000 });
console.log("without a model:", (r.stdout.toString() + r.stderr.toString()).trim().slice(-200));
fs.rmSync(process.env.TOKENCODE_HOME, { recursive: true, force: true });
process.exit(0);
