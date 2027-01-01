// Run on Windows before a release: the CUDA build downloads, unpacks and starts. There is no card there.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
process.env.TOKENCODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode cuda "));
const { install } = await import("../src/cuda"), { cudaDir, cudaServer } = await import("../src/models");
const exe = await install(new AbortController().signal, () => {}, false);
const need = ["ggml-cuda.dll", "cudart64_12.dll", "cublas64_12.dll", "cublasLt64_12.dll"].filter((f) => !fs.existsSync(path.join(cudaDir(), f)));
if (need.length || exe !== cudaServer()) throw new Error(`missing: ${need.join(", ") || "llama-server"}`);
console.log("ok: the CUDA build is set up at", exe);
fs.rmSync(process.env.TOKENCODE_HOME, { recursive: true, force: true });
let refused = false;
try { await install(new AbortController().signal, () => {}); } catch (e: any) { refused = /did not find the graphics card/.test(e.message); }
if (!refused || cudaServer() || fs.existsSync(cudaDir())) throw new Error("a build that finds no card must not be used");
console.log("ok: without a card it is removed again");
const dory = await import("../src/dory"), { doryServer } = await import("../src/models");
const own = await dory.install(new AbortController().signal);
const { supports } = await import("../src/hub");
if (own !== doryServer() || !supports(own, "dory2")) throw new Error("the engine for Dory 2.0 is not in use");
console.log("ok: the engine for Dory 2.0 is set up at", own);
if (dory.cudaBuilt) {
  const { doryCudaServer, doryCudaDir } = await import("../src/models");
  const quick = await dory.installCuda(new AbortController().signal, () => {}, false);
  if (quick !== doryCudaServer() || !supports(quick, "dory2") || fs.existsSync(path.join(doryCudaDir(), "ggml-vulkan.dll"))) throw new Error("Dory's engine for NVIDIA cards is not complete");
  console.log("ok: Dory's engine for NVIDIA cards is set up at", quick);
}
process.exit(0);
