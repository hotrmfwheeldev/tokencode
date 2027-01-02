/**
 * tokencode — the last task's file edits, kept in memory so the user can take them back.
 *
 * Only edit_file records here. Files changed by shell commands are not tracked, except that a
 * tracked file is compared with how the task left it (a formatter may have run on it).
 */
import fs from "node:fs";
import path from "node:path";
import { relTo, safeResolve } from "./util";

interface Entry { before: Buffer | null; after: Buffer | null; mode?: number }
export interface UndoResult { restored: string[]; skipped: string[]; failed: string[] }

const readOrNull = (file: string): Buffer | null => {
  try {
    return fs.readFileSync(file);
  } catch (err: any) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
    throw err;
  }
};
const same = (a: Buffer | null, b: Buffer | null) => (a && b ? a.equals(b) : a === b);

export class EditLog {
  readonly id = crypto.randomUUID();
  readonly root: string;
  private entries = new Map<string, Entry>();
  private newDirs = new Set<string>();

  constructor(root: string) {
    this.root = fs.realpathSync.native(root);
  }

  /** Call before writing. Only the first call for a file counts: that is its state before the task. */
  record(abs: string, before: Buffer | null, mode?: number): void {
    // One key per real file, whatever link or letter case the model used.
    const missing: string[] = [];
    let existing = abs;
    while (!fs.existsSync(existing)) {
      missing.unshift(path.basename(existing));
      existing = path.dirname(existing);
    }
    let dir = fs.realpathSync.native(existing);
    const file = path.join(dir, ...missing);
    for (const part of missing.slice(0, -1)) this.newDirs.add((dir = path.join(dir, part)));
    if (!this.entries.has(file)) this.entries.set(file, { before, after: null, mode });
  }

  /** End of the task: remember how it left each file, and forget files that ended up unchanged. */
  settle(): void {
    for (const [file, e] of this.entries) {
      try {
        e.after = readOrNull(file);
        if (same(e.before, e.after)) this.entries.delete(file);
      } catch {
        this.entries.delete(file); // unreadable now, so it could not be restored safely
      }
    }
  }

  /** What the task has changed so far, as text. `before` null: the file is new, `now` null: it is gone. */
  changes(): { path: string; before: string | null; now: string | null }[] {
    return [...this.entries].flatMap(([file, e]) => {
      try {
        const now = readOrNull(file);
        if (same(e.before, now) || [e.before, now].some((b) => b && (b.length > 1_000_000 || b.includes(0)))) return [];
        return [{ path: relTo(this.root, file).split(path.sep).join("/"), before: e.before?.toString("utf8") ?? null, now: now?.toString("utf8") ?? null }];
      } catch { return []; }
    });
  }

  get size(): number {
    return this.entries.size;
  }

  /** `changed` files were modified after the task; undo leaves them alone. */
  list(): { path: string; created: boolean; changed: boolean }[] {
    return [...this.entries].map(([file, e]) => ({ path: relTo(this.root, file), created: e.before === null, changed: !this.untouched(file, e) }));
  }

  /** Files that could not be written stay recorded, so undo can be tried again. */
  undo(): UndoResult {
    const out: UndoResult = { restored: [], skipped: [], failed: [] };
    for (const [file, e] of this.entries) {
      const rel = relTo(this.root, file);
      if (!this.untouched(file, e)) {
        out.skipped.push(rel);
        this.entries.delete(file);
        continue;
      }
      try {
        if (e.before === null) fs.rmSync(file);
        else {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, e.before, { mode: e.mode });
        }
        out.restored.push(rel);
        this.entries.delete(file);
      } catch (err: any) {
        out.failed.push(`${rel} (${err?.message ?? err})`);
        // A half-finished write must not look like the user's own change on the next try.
        try { e.after = readOrNull(file); } catch { /* still unreadable */ }
      }
    }
    // Deepest first; a folder that has anything else in it stays.
    for (const dir of [...this.newDirs].sort((a, b) => b.length - a.length)) {
      try { fs.rmdirSync(dir); } catch { /* not empty, or already gone */ }
    }
    return out;
  }

  private untouched(file: string, e: Entry): boolean {
    try {
      safeResolve(this.root, file); // a folder may have become a link out of the project
      if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
      return same(readOrNull(file), e.after);
    } catch {
      return false;
    }
  }
}

export function describeUndo(r: UndoResult): string {
  return [
    r.restored.length ? `Undid edits to ${r.restored.join(", ")}.` : "No files were restored.",
    r.skipped.length ? `Left alone because they changed after the task: ${r.skipped.join(", ")}.` : "",
    r.failed.length ? `Could not restore: ${r.failed.join(", ")}. Close anything using them and undo again.` : "",
  ].filter(Boolean).join(" ");
}
