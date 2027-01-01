/**
 * Saved states of a project's text files, so that a round that made things worse can be taken back.
 * Kept in ~/.tokencode/versions, never in the project, and independent of git.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { safeResolve } from "./util";

type Files = Record<string, { sum: string; size: number; time: number }>;
export interface Version { id: string; at: number; text: string; /** false: the user's check failed */ ok: boolean; files: Files }
const KEEP = 40;

export class Versions {
  private dir: string;
  constructor(private root: string) {
    const home = process.env.TOKENCODE_HOME ?? path.join(os.homedir(), ".tokencode");
    this.dir = path.join(home, "versions", new Bun.CryptoHasher("sha1").update(path.resolve(root)).digest("hex").slice(0, 16));
  }
  private blob = (sum: string) => path.join(this.dir, "files", sum);

  /** Oldest first. */
  list(): Version[] {
    try { return JSON.parse(fs.readFileSync(path.join(this.dir, "list.json"), "utf8")); } catch { return []; }
  }

  /** null: nothing changed since the last one. `names` are the files of the project as the scanner sees them. */
  save(names: string[], text: string, ok = true): Version | null {
    fs.mkdirSync(path.join(this.dir, "files"), { recursive: true, mode: 0o700 });
    const all = this.list(), last = all.at(-1), files: Files = {};
    for (const name of names) {
      try {
        const file = path.join(this.root, name), s = fs.statSync(file), old = last?.files[name];
        if (old && old.size === s.size && old.time === s.mtimeMs && Date.now() - s.mtimeMs > 3000) { files[name] = old; continue; }
        const data = fs.readFileSync(file), sum = new Bun.CryptoHasher("sha1").update(data).digest("hex");
        if (!fs.existsSync(this.blob(sum))) { fs.writeFileSync(`${this.blob(sum)}.tmp`, data, { mode: 0o600 }); fs.renameSync(`${this.blob(sum)}.tmp`, this.blob(sum)); }
        files[name] = { sum, size: data.length, time: s.mtimeMs };
      } catch { /* deleted or locked just now */ }
    }
    if (last && !changed(last.files, files).length) return null;
    const v: Version = { id: crypto.randomUUID(), at: Date.now(), text, ok, files };
    // The first one is how the project was before, so it stays.
    const kept = [...all, v].filter((_, i, list) => i === 0 || i >= list.length - KEEP);
    fs.writeFileSync(path.join(this.dir, "list.json.tmp"), JSON.stringify(kept), { mode: 0o600 });
    fs.renameSync(path.join(this.dir, "list.json.tmp"), path.join(this.dir, "list.json"));
    if (kept.length <= all.length) {
      const used = new Set(kept.flatMap((k) => Object.values(k.files).map((f) => f.sum)));
      for (const f of fs.readdirSync(path.join(this.dir, "files"))) if (!used.has(f)) fs.rmSync(this.blob(f), { force: true });
    }
    return v;
  }

  /** Puts the files back as they were. The state before is saved first, so this can be taken back as well. */
  restore(id: string, names: string[]): { version: Version; before: Version | null; written: string[]; removed: string[]; failed: string[] } {
    const version = this.list().find((v) => v.id === id);
    if (!version) throw new Error("That version is no longer there.");
    const before = this.save(names, "Before going back"), now = (before ?? this.list().at(-1)!).files;
    const written: string[] = [], removed: string[] = [], failed: string[] = [];
    for (const name of changed(now, version.files)) {
      try {
        const file = safeResolve(this.root, name, { mustExist: false }), want = version.files[name];
        if (!want) { fs.rmSync(file); removed.push(name); continue; }
        const data = fs.readFileSync(this.blob(want.sum));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, data);
        written.push(name);
      } catch { failed.push(name); }
    }
    return { version, before, written, removed, failed };
  }
}

/** Names of files that differ between two states. */
export const changed = (a: Files, b: Files) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((n) => a[n]?.sum !== b[n]?.sum);
