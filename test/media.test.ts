import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { accessOf, conflicts } from "../src/access";
import { mediaTool, type Kind } from "../src/tools/media";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tc-media-")));
const gallery = fs.mkdtempSync(path.join(os.tmpdir(), "tc-gallery-"));
const calls: { kind: Kind; prompt: string; from?: string }[] = [];
let working = 0, most = 0;
const make = async (kind: Kind, prompt: string, from: string | undefined) => {
  calls.push({ kind, prompt, from });
  most = Math.max(most, ++working);
  await Bun.sleep(20);
  working--;
  if (prompt === "fail") throw new Error("out of memory");
  const file = path.join(gallery, `${calls.length}.${{ picture: "png", video: "webm", "3D": "glb" }[kind]}`);
  fs.writeFileSync(file, `${kind}: ${prompt}`);
  return { file, about: "64x64" };
};
const saved: [string, Buffer | null][] = [], stop = new AbortController();
const ctx = (more: object = {}) => ({ root, cfg: { vision: false }, signal: stop.signal, markRepoDirty() {}, recordEdit: (f: string, b: Buffer | null) => saved.push([path.relative(root, f), b]), ...more }) as any;
const tool = mediaTool(["picture", "video", "3D"], make);

test("a model has something made, and it lands in the project so that it can be undone", async () => {
  const r = await tool.run({ kind: "picture", prompt: "a tree", path: "art/tree.png" }, ctx());
  expect(r.ok).toBe(true);
  expect(r.output).toStartWith("Saved art/tree.png: 64x64. The user sees it. You cannot see it");
  expect(fs.readFileSync(path.join(root, "art/tree.png"), "utf8")).toBe("picture: a tree");
  expect(saved.pop()).toEqual(["art/tree.png", null]);
  await tool.run({ kind: "picture", prompt: "a bush", path: "art/tree.png" }, ctx());
  expect(saved.pop()![1]!.toString()).toBe("picture: a tree");
  const seen = await tool.run({ kind: "picture", prompt: "a tree", path: "art/tree.png" }, ctx({ cfg: { vision: true } }));
  expect(seen.meta).toEqual({ image: "art/tree.png" });
});
test("the ending of the file is what it really is, and the model is told", async () => {
  expect((await tool.run({ kind: "3d", prompt: "a car", path: "car.obj" }, ctx())).output).toStartWith("Saved car.glb:");
  expect((await tool.run({ kind: "video", prompt: "rain", path: "media/rain" }, ctx())).output).toStartWith("Saved media/rain.webm:");
  expect(fs.existsSync(path.join(root, "car.obj"))).toBe(false);
});
test("it starts from a picture of the project, and never leaves the project", async () => {
  await tool.run({ kind: "3D", prompt: "the tree", path: "tree.glb", from: "art/tree.png" }, ctx());
  expect(calls.at(-1)!.from).toStartWith("data:image/png;base64,");
  const before = calls.length;
  for (const bad of [{ path: "../out.png" }, { path: "a.png", from: "../../etc/passwd" }, { path: "a.png", from: "tree.glb" }, { path: "art" }, { path: "" }, { path: "a.png", prompt: " " }, { path: "a.png", kind: "sound" }])
    expect([bad, (await tool.run({ kind: "picture", prompt: "x", ...bad }, ctx())).ok]).toEqual([bad, false]);
  expect(calls).toHaveLength(before);
  expect((mediaTool(["video"], make).parameters as any).properties.kind.enum).toEqual(["video"]);
});
test("one at a time, a failure stops nothing else, and agents of a swarm leave it alone", async () => {
  most = 0;
  const r = await Promise.all(["a", "fail", "b"].map((prompt, i) => tool.run({ kind: "picture", prompt, path: `${i}.png` }, ctx())));
  expect(r.map((x) => x.ok)).toEqual([true, false, true]);
  expect(r[1]!.output).toBe("out of memory");
  expect(most).toBe(1);
  expect((await tool.run({ kind: "picture", prompt: "x", path: "s.png" }, ctx({ mayWrite: () => null }))).output).toContain("other agents");
  const a = accessOf("make_media", { path: "a.png" }, root);
  expect(conflicts(a, accessOf("read_file", { path: "b.ts" }, root))).toBe(true);
});
