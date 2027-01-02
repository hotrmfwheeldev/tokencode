import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cube } from "./cube";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tc-studio-")), before = process.env.TOKENCODE_HOME;
const studio = await import("../src/studio");
const jobs = new Map<string, any>();
let asked: any = null, server: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  process.env.TOKENCODE_HOME = home;
  server = Bun.serve({ port: 0, async fetch(req) {
    const p = new URL(req.url).pathname;
    if (p.endsWith("_gen")) {
      asked = { path: p, body: await req.json() };
      if (asked.body.prompt === "refuse") return Response.json({ error: { message: "bad size" } }, { status: 400 });
      jobs.set("j1", { n: 0, prompt: asked.body.prompt });
      return Response.json({ id: "j1", status: "queued" }, { status: 202 });
    }
    const j = jobs.get("j1");
    if (p.endsWith("/cancel")) { j.cancel = true; return Response.json({}); }
    if (j.cancel) return Response.json({ status: "cancelled" });
    if (j.prompt === "forever" || j.n++ < 1) return Response.json({ status: "generating", progress: { stage: "sampling", completed: 1, total: 4 } });
    if (j.prompt === "fail") return Response.json({ status: "failed", error: { message: "out of memory" } });
    return Response.json({ status: "completed", result: { images: [{ b64_json: Buffer.from("PNG").toString("base64") }] } });
  } });
});
afterAll(() => { server.stop(true); if (before === undefined) delete process.env.TOKENCODE_HOME; else process.env.TOKENCODE_HOME = before; fs.rmSync(home, { recursive: true, force: true }); });
type Maker = import("../src/studio").Maker;
const [picture, video, solid] = studio.MAKERS as [Maker, Maker, Maker];
const go = (prompt: string, stop = new AbortController(), said: string[] = []) => studio.make(picture, prompt, studio.wish("seed 7", "picture"), [], stop.signal, (t) => { said.push(t); if (prompt === "forever") stop.abort(); }, `http://127.0.0.1:${server.port}`);

test("shape, length and seed come from the words of the request", () => {
  const of = (t: string, k: "picture" | "video" = "picture") => { const { width, height, seconds } = studio.wish(t, k); return [width, height, seconds]; };
  expect(of("a fox")).toEqual([1024, 1024, 3]);
  expect(of("a portrait of a fox")).toEqual([832, 1216, 3]);
  expect(of("a wide banner")).toEqual([1216, 832, 3]);
  expect(of("a fox, 1280x720")).toEqual([1280, 720, 3]);
  expect(of("a fox 9000x9000")).toEqual([1536, 1536, 3]);
  expect(of("a fox runs", "video")).toEqual([832, 480, 3]);
  expect(of("vertical, 5 seconds", "video")).toEqual([480, 832, 5]);
  expect(of("60s of a fox", "video")[2]).toBe(5);
  expect(studio.wish("a fox, seed 42", "picture").seed).toBe(42);
});
test("a change keeps the shape of the picture it starts from", () => {
  const png = (w: number, h: number) => { const b = Buffer.alloc(32); b.writeUInt32BE(0x89504e47, 0); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return `data:image/png;base64,${b.toString("base64")}`; };
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, 2, 0, 3, 0, 3, 0, 0, 0]);
  expect(studio.shapeOf(`data:image/jpeg;base64,${jpeg.toString("base64")}`)).toEqual({ width: 768, height: 512 });
  expect(studio.shapeOf("data:image/png;base64,AAAA")).toBeUndefined();
  const of = (t: string, k: "picture" | "video", w: number, h: number) => { const r = studio.wish(t, k, studio.shapeOf(png(w, h))); return [r.width, r.height]; };
  expect(of("make it blue", "picture", 1024, 1024)).toEqual([1024, 1024]);
  const [w, h] = of("make it blue", "picture", 1280, 720) as [number, number];
  expect(w / h).toBeCloseTo(16 / 9, 1);
  expect(of("animate it", "video", 720, 1280)).toEqual([448, 832]);
  expect(of("make it a portrait", "picture", 1280, 720)).toEqual([832, 1216]);
});
test("a change is told from a new picture", () => {
  for (const t of ["make it blue", "now add a hat", "ok remove the sign", "change the background", "animate it"]) expect([t, studio.isChange(t)]).toEqual([t, true]);
  for (const t of ["a fox in the snow", "make a picture of a fox", "a changeling", "draw a castle"]) expect([t, studio.isChange(t)]).toEqual([t, false]);
});
test("a picture is made, kept under its words, and can be read by name only", async () => {
  const said: string[] = [], r = await go("A Red Fox!", undefined, said);
  expect(r.file).toMatch(/^[\d-]+-a-red-fox\.png$/);
  expect(fs.readFileSync(studio.made(r.file)!, "utf8")).toBe("PNG");
  expect(said).toContain("Drawing, step 2 of 4");
  expect(asked).toMatchObject({ path: "/sdcpp/v1/img_gen", body: { width: 1024, seed: 7, sample_params: { sample_steps: 4 } } });
  for (const bad of ["../" + r.file, "x.png", "/etc/passwd", "a.exe", ""]) expect(studio.made(bad)).toBeNull();
});
test("stopping and failing say so", async () => {
  await expect(go("forever")).rejects.toThrow("Stopped.");
  await expect(go("fail")).rejects.toThrow("out of memory");
  await expect(go("refuse")).rejects.toThrow("bad size");
});
test("video uses the steps the model was trained for, and starts from a picture", () => {
  const b = studio.request(video, "x", studio.wish("2 seconds", "video"), ["data:image/png;base64,AA"]).body as any;
  expect(b).toMatchObject({ video_frames: 33, fps: 16, init_image: "data:image/png;base64,AA", output_format: "avi" });
  expect(b.sample_params.custom_sigmas).toHaveLength(4);
});
/** Stands in for the engine: says what the real one says by its source code, and writes a cube. */
function program(end: string): string {
  const file = path.join(home, `cli-${end.replace(/\W+/g, "")}`), glb = path.join(home, "cube.glb");
  fs.writeFileSync(glb, cube());
  fs.writeFileSync(file, `#!/bin/sh\necho "[1/6] preprocess $1 (BiRefNet bg removal, 512)"\necho "$@" > args.txt\necho "[3/6] sparse-structure flow + decode"\necho "      [flow] [#####...............]  3/12    2.1s  ~6s left   "\necho "[4/7] shape SLAT flow (512)"\n${end}\ncp "${glb}" "$2"\necho "done in 1.0s -> $2"\n`, { mode: 0o755 });
  return file;
}
const shaped = (end: string, stop = new AbortController(), said: string[] = [], text = "a cube") => studio.sculpt(solid, "data:image/png;base64,AAAA", text, 7, stop.signal, (t) => { said.push(t); if (end.startsWith("sleep") && t === "Working out the shape") stop.abort(); }, program(end));
test.skipIf(process.platform === "win32")("a 3D model is made from a picture, says how far it is, and can be looked at", async () => {
  const said: string[] = [], r = await shaped(":", undefined, said, "A cube, high detail");
  expect(said).toEqual(["Cutting it out", "Finding the rough shape", "Finding the rough shape, step 4 of 12", "Working out the shape"]);
  expect(r.file).toMatch(/-a-cube-high-detail\.glb$/);
  expect(fs.readFileSync(path.join(home, "args.txt"), "utf8").trim()).toBe("studio/out/shape.png studio/out/shape.glb --models studio/trellis2 --seed 7 --res 1024 --webp off --require-gpu");
  expect(studio.about(r.file)).toMatch(/^12 faces, 0\.0 MB$/);
  expect(studio.seen(studio.made(r.file)!, 30, 15, 64, true).subarray(1, 4).toString()).toBe("PNG");
  expect(fs.readdirSync(path.join(home, "studio", "out"))).toEqual([]);
});
test.skipIf(process.platform === "win32")("3D that is stopped or fails says so", async () => {
  const start = Date.now();
  await expect(shaped("sleep 20")).rejects.toThrow("Stopped.");
  expect(Date.now() - start).toBeLessThan(5000);
  await expect(shaped('echo "[trellis] failed: out of memory on Vulkan0" >&2; exit 1')).rejects.toThrow("could not be made: failed: out of memory on Vulkan0. If memory");
  expect(fs.readFileSync(path.join(home, "studio", "last-3d.txt"), "utf8")).toContain("ended with 1\n\n[1/6] preprocess");
  await expect(studio.sculpt(solid, "data:image/webp;base64,AAAA", "x", 1, new AbortController().signal, () => {}, "none")).rejects.toThrow("PNG or JPEG");
});
test("512 unless more detail is asked for", () => {
  for (const t of ["a chair, high detail", "very detailed dragon", "a car in 1024", "high quality helmet"]) expect([t, studio.wantsFine(t)]).toEqual([t, true]);
  for (const t of ["a chair", "a high tower", "a detailed map"]) expect([t, studio.wantsFine(t)]).toEqual([t, false]);
  expect(studio.forShape("a 3D model of a teapot")).toStartWith("a teapot. One single object");
});
test("every download is pinned to a revision and a checksum", () => {
  for (const p of studio.MAKERS.flatMap((m) => m.parts)) { expect(p.url).toMatch(/^https:\/\/huggingface\.co\/[\w.-]+\/[\w.-]+\/resolve\/[0-9a-f]{40}\//); expect(p.sha256).toMatch(/^[0-9a-f]{64}$/); }
  expect(studio.installed(picture)).toBe(false);
  for (const f of [...studio.SHAPES.vulkan, ...studio.SHAPES.cuda]) expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
});
