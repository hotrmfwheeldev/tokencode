import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as basalt from "../src/basalt";
import { judge, parseDevices, parseNvidia, type Raw } from "../src/hardware";
import { FEATURED, packs } from "../src/hub";

const G = 1024 ** 3;
const pc = (o: Partial<Raw> & { smi?: string; list?: string }): Raw => ({ nvidia: parseNvidia(o.smi ?? ""), devices: parseDevices(o.list ?? ""), ram: 16 * G, disk: 1e12, cpu: "x", cores: 8, platform: "win32", cpuArch: "x64", ...o });
const smi = (name: string, mib: number, arch = "12.0", driver = "591.44", i = 0) => `${i}, NVIDIA GeForce ${name}, ${mib}, ${driver}, ${arch}\n`;
const vk = (name: string, mib: number) => `  Vulkan0: ${name} (${mib} MiB, ${mib - 500} MiB free)\n`;

test("each kind of computer gets the engine that runs on it", () => {
  const engine = (o: Parameters<typeof pc>[0]) => judge(pc(o)).engine;
  for (const [n, m] of [["RTX 5050", 8151], ["RTX 5060", 8151], ["RTX 5070 Ti", 16303], ["RTX 5090", 32607]] as const) expect(engine({ smi: smi(n, m) })).toBe("basalt");
  expect(engine({ smi: smi("RTX 4060", 8188, "8.9") })).toBe("llama.cpp");
  expect(engine({ list: vk("AMD Radeon RX 9070 XT", 16368) })).toBe("llama.cpp");
  expect(engine({ list: vk("Intel(R) Arc(TM) B580 Graphics", 12216) })).toBe("llama.cpp");
  expect(engine({})).toBe("llama.cpp");
  expect(engine({ smi: smi("RTX 5090", 32607), platform: "darwin" })).toBe("llama.cpp");
  expect(judge(pc({ smi: smi("RTX 5070", 12227, "12.0", "572.16") })).why).toContain("Update the NVIDIA driver");
  expect(parseNvidia("NVIDIA-SMI has failed because it couldn't communicate with the driver")).toEqual([]);
});

test("memory is counted once, whoever owns it", () => {
  // The processor's own graphics add nothing; both tools seeing one card does not make it two.
  const h = judge(pc({ smi: smi("RTX 5060", 8151), list: `${vk("NVIDIA GeForce RTX 5060", 8151)}  Vulkan1: AMD Radeon(TM) Graphics (8000 MiB, 7900 MiB free)\n` }));
  expect(h.gpus.map((g) => [g.name, g.arch])).toEqual([["NVIDIA GeForce RTX 5060", "12.0"]]);
  const mac = judge(pc({ list: "  MTL0: Apple M4 Pro (18186 MiB, 18185 MiB free)\n", ram: 24 * G, platform: "darwin", cpuArch: "arm64" }));
  expect(mac.unified).toBe(true);
  expect(mac.vram + mac.memory).toBeLessThan(24 * G);
  // A laptop with an RTX 50 as its second card: Basalt is told which one.
  expect(judge(pc({ smi: smi("RTX 3060", 12288, "8.6") + smi("RTX 5070", 12227, "12.0", "591.44", 1) })).blackwell?.index).toBe(1);
});

const plan = (name: string, vram: number, ram: number, goal: any = "balanced", id = "qwen4") => packs(FEATURED.find((f) => f.id === id)!.repos, judge(pc({ smi: smi(name, vram), ram: ram * G })), goal);
test("Basalt files are matched to the card and memory", () => {
  expect(plan("RTX 5060", 8151, 16)[0]!.name).toContain("STQ-2.");
  expect(plan("RTX 5090", 32607, 64)[0]!.name).toBe("Qwen4-35B-A3B-NVFP4");
  expect(plan("RTX 5060", 8151, 16, "balanced", "muse")).toEqual([]); // dense: has to fit the card
  expect(plan("RTX 5070 Ti", 16303, 32, "balanced", "muse").length).toBeGreaterThan(0);
  expect(plan("RTX 4090", 24564, 64).length + packs(FEATURED[0]!.repos, judge(pc({ smi: smi("RTX 4090", 24564, "8.9") })), "balanced").length).toBeGreaterThan(0);
  expect(packs(FEATURED[0]!.repos, judge(pc({ smi: smi("RTX 4090", 24564, "8.9") })), "balanced")).toEqual([]);
  expect(plan("RTX 5060", 8151, 16, "context")[0]!.fit!.context).toBe(32768);
  expect(plan("RTX 5070 Ti", 16303, 32, "context")[0]!.fit!.context).toBe(131072);
});

let dir: string, before: string | undefined;
beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode basalt ")); before = process.env.TOKENCODE_HOME; process.env.TOKENCODE_HOME = dir; });
afterAll(() => { if (before === undefined) delete process.env.TOKENCODE_HOME; else process.env.TOKENCODE_HOME = before; fs.rmSync(dir, { recursive: true, force: true }); });
test("a configured model is offered only while Basalt and its file exist", () => {
  const hw = judge(pc({ smi: smi("RTX 5060", 8151) })), p = basalt.PACKS[0]!, file = path.join(dir, p.file);
  const config = JSON.parse(fs.readFileSync(basalt.configure(p, file, basalt.fitPack(p, hw, 32768)!, hw), "utf8"));
  expect(config).toMatchObject({ version: 2, models: [{ model: file, gpu: "0", kv: "int8", "max-context": 32768 }], server: { host: "127.0.0.1", port: basalt.BASALT_PORT } });
  expect(basalt.profiles()).toEqual({});
  const root = path.join(basalt.home(), `basalt-v${basalt.VERSION}-${process.platform === "win32" ? "windows" : "linux"}-x64`);
  fs.mkdirSync(path.join(root, "bin"), { recursive: true });
  for (const f of [".tokencode-ready", process.platform === "win32" ? "bin/basalt.exe" : "bin/basalt"]) fs.writeFileSync(path.join(root, f), "");
  expect(basalt.profiles()).toEqual({}); // the model file is missing
  fs.writeFileSync(file, "");
  expect(Object.keys(basalt.profiles())).toEqual([basalt.packName(p)]);
});
