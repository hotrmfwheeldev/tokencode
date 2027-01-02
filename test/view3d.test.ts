import { expect, test } from "bun:test";
import { look, readGlb, readPng, writePng } from "../src/view3d";
import { cube } from "./cube";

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
