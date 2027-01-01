import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { adoptOldFolders } from "../src/config";

test("settings from before the rename move over once and never overwrite", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode-rename-")), at = (...p: string[]) => path.join(home, ...p);
  fs.mkdirSync(at(".forge")); fs.writeFileSync(at(".forge", "a"), "old");
  adoptOldFolders(home);
  expect(fs.readFileSync(at(".tokencode", "a"), "utf8")).toBe("old");
  expect(fs.existsSync(at(".forge"))).toBe(false);
  fs.mkdirSync(at(".forge")); fs.writeFileSync(at(".forge", "a"), "other");
  adoptOldFolders(home);
  expect(fs.readFileSync(at(".tokencode", "a"), "utf8")).toBe("old");
  fs.rmSync(home, { recursive: true, force: true });
});
