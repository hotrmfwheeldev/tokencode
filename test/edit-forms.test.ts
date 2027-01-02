import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { editFileTool } from "../src/tools/edit";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode-forms-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const file = path.join(root, "a.js"), edit = async (args: object, before = "one\ntwo\nthree\n") => {
  fs.writeFileSync(file, before);
  const r = await editFileTool.run({ path: "a.js", ...args }, { root, markRepoDirty() {} } as any);
  return { ...r, now: fs.readFileSync(file, "utf8") };
};

test("the field names of other coding tools are understood", async () => {
  for (const args of [{ old_str: "two", new_str: "2" }, { oldText: "two", newText: "2" }, { search: "two", replace: "2" }, { old_string: "two", replacement: "2" }, { old_string: "two", new_string: "2", start_line: 9, end_line: 9 }]) {
    const r = await edit(args);
    expect([JSON.stringify(args), r.ok, r.now]).toEqual([JSON.stringify(args), true, "one\n2\nthree\n"]);
  }
  expect((await edit({ file_text: "all\n" })).now).toBe("all\n");
  expect((await edit({ start_line: 2, end_line: 2, replacement: "2" })).now).toBe("one\n2\nthree\n");
});

test("an edit that says too little hears what came and what is missing, and changes nothing", async () => {
  const half = await edit({ new_string: "2" }), none = await edit({});
  expect([half.ok, half.now]).toEqual([false, "one\ntwo\nthree\n"]);
  expect(half.output).toBe("Nothing was changed: only new_string came with the path. Send it again with old_string, the exact lines that it replaces (or start_line and end_line).");
  expect(none.output).toContain("only the path came. Send {path, old_string, new_string}");
  const fresh = await editFileTool.run({ path: "b.js", new_string: "x" }, { root, markRepoDirty() {} } as any);
  expect([fresh.ok, fs.existsSync(path.join(root, "b.js"))]).toEqual([false, false]);
  expect(fresh.output).toContain("does not exist yet: send its whole text as content");
});
