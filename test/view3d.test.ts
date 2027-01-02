import { expect, test } from "bun:test";
import { look, readGlb, readPng, writePng } from "../src/view3d";

/** A cube whose sides have the colours of a 4 x 1 texture: front red, right green, back blue, the rest white. */
export function cube(): Buffer {
  const skin = writePng({ width: 4, height: 1, rgba: Uint8Array.from([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]) });
  const sides: [number[], number[], number[], number][] = [[[0, 0, 1], [1, 0, 0], [0, 1, 0], 0], [[1, 0, 0], [0, 0, -1], [0, 1, 0], 1], [[0, 0, -1], [-1, 0, 0], [0, 1, 0], 2], [[-1, 0, 0], [0, 0, 1], [0, 1, 0], 3], [[0, 1, 0], [1, 0, 0], [0, 0, -1], 3], [[0, -1, 0], [1, 0, 0], [0, 0, 1], 3]];
  const at: number[] = [], out: number[] = [], uv: number[] = [], faces: number[] = [];
  for (const [n, r, u, colour] of sides) {
    const first = at.length / 3;
    for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const) { at.push(...n.map((v, k) => 5 + v + a * r[k]! + b * u[k]!)); out.push(...n); uv.push((colour + 0.5) / 4, 0.5); }
    faces.push(first, first + 1, first + 2, first, first + 2, first + 3);
  }
  const parts = [Buffer.from(new Float32Array(at).buffer), Buffer.from(new Float32Array(out).buffer), Buffer.from(new Float32Array(uv).buffer), Buffer.from(new Uint32Array(faces).buffer), skin];
  let from = 0;
  const bufferViews = parts.map((p) => { const v = { buffer: 0, byteOffset: from, byteLength: p.length }; from += p.length; return v; });
  const json = Buffer.from(JSON.stringify({ asset: { version: "2.0" }, meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3, material: 0, mode: 4 }] }], materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }], textures: [{ source: 0 }], images: [{ bufferView: 4, mimeType: "image/png" }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 24, type: "VEC3" }, { bufferView: 1, componentType: 5126, count: 24, type: "VEC3" }, { bufferView: 2, componentType: 5126, count: 24, type: "VEC2" }, { bufferView: 3, componentType: 5125, count: 36, type: "SCALAR" }], bufferViews }).padEnd(1200));
  const head = Buffer.alloc(20), mid = Buffer.alloc(8);
  head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(28 + json.length + from, 8); head.writeUInt32LE(json.length, 12); head.writeUInt32LE(0x4e4f534a, 16);
  mid.writeUInt32LE(from, 0); mid.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([head, json, mid, ...parts]);
}
const middle = (s: ReturnType<typeof look>) => { const o = ((s.height / 2) * s.width + s.width / 2) * 4; return [...s.rgba.subarray(o, o + 4)]; };

test("a 3D file is seen from the side that is asked for", () => {
  const s = readGlb(cube());
  expect(s.faces).toHaveLength(36);
  expect(s.size).toEqual([2, 2, 2]);
  const main = (turn: number, tilt = 0) => { const [r, g, b] = middle(look(s, turn, tilt, 64)) as [number, number, number]; return r > 100 && g > 100 && b > 100 ? "white" : r > 100 ? "red" : g > 100 ? "green" : "blue"; };
  expect([main(0), main(180), main(0, 89)]).toEqual(["red", "blue", "white"]);
  expect([main(90), main(270)].sort()).toEqual(["green", "white"]);
  expect(look(s, 0, 0, 64).rgba[3]).toBe(0); // nothing in the corner
});
test("pictures come back as they were written", () => {
  const rgba = Uint8Array.from({ length: 5 * 3 * 4 }, (_, i) => (i * 37) % 256), b = writePng({ width: 5, height: 3, rgba });
  expect(readPng(b)).toEqual({ width: 5, height: 3, rgba });
  expect(readPng(new Uint8Array(40))).toBeNull();
});
test("something else than a 3D file is refused", () => {
  expect(() => readGlb(Buffer.from("not a model at all, just some text"))).toThrow("not a 3D file");
});
