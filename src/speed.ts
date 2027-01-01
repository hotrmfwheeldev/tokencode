/** Work the harness can do itself, so the model does not spend a round-trip asking for it. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listProject } from "./tools/extra";
import { safeResolve } from "./util";

const MAX_ATTACH = 14_000;

/** Project files the text names, by path or unique suffix. */
export function mentioned(root: string, text: string): string[] {
  const names = text.match(/[\w@./-]+\.[A-Za-z][A-Za-z0-9]{0,6}/g);
  if (!names) return [];
  const files = listProject(root, "**/*", 4000);
  const out = new Set<string>();
  for (const raw of names) {
    const name = raw.replace(/^\.\//, "");
    const hits = files.includes(name) ? [name] : files.filter((f) => f.endsWith(`/${name}`));
    if (hits.length === 1) out.add(hits[0]!);
  }
  return [...out];
}

/** Whole small files only, numbered like read_file output, within a fixed budget. */
export function attachment(root: string, text: string, maxChars = MAX_ATTACH): string {
  let room = maxChars;
  const parts: string[] = [];
  for (const file of mentioned(root, text)) {
    try {
      const abs = safeResolve(root, file, { mustExist: true });
      if (fs.statSync(abs).size > room) continue;
      const body = fs.readFileSync(abs, "utf8");
      if (body.includes("\0")) continue;
      const numbered = body.replace(/\n$/, "").split("\n").map((l, i) => `${i + 1}| ${l}`).join("\n");
      if (numbered.length > room) continue;
      parts.push(`=== ${file}\n${numbered}`);
      room -= numbered.length;
    } catch {
      /* unreadable: the model can ask */
    }
  }
  return parts.length
    ? `<attached_files note="already read in full; use directly. 'N| ' prefixes are not part of the file">\n${parts.join("\n")}\n</attached_files>`
    : "";
}

const store = () => path.join(os.homedir(), ".tokencode", "verify.json");
const saved = (): Record<string, string> => {
  try { return JSON.parse(fs.readFileSync(store(), "utf8")); } catch { return {}; }
};
export const savedVerify = (root: string): string => saved()[path.resolve(root)] ?? "";
export function saveVerify(root: string, command: string): void {
  fs.mkdirSync(path.dirname(store()), { recursive: true });
  fs.writeFileSync(store(), JSON.stringify({ ...saved(), [path.resolve(root)]: command }));
}
/** A suggestion only: nothing from a repository runs until the user sets it. */
export function suggestVerify(root: string): string {
  try {
    const scripts = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).scripts ?? {};
    return scripts.test ? "npm test" : "";
  } catch {
    return fs.existsSync(path.join(root, "Cargo.toml")) ? "cargo test" : fs.existsSync(path.join(root, "go.mod")) ? "go test ./..." : "";
  }
}
