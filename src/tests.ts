/**
 * Which tests use what was changed. Whoever runs only the test next to the edit does not notice what broke further away: in Modulator's trial
 * (PathGuided, Apache-2.0, see NOTICE) naming the tests that had not run took small models from 22 to 27 of 30 tasks, with fewer tokens. Written anew for tokencode.
 */
import path from "node:path";
import { means } from "./callers";

const CODE = /\.(?:[cm]?[jt]sx?|vue|svelte|py|go)$/i, NAMED = /(?:^|\/)(?:tests?|__tests__|specs?)\/|[._-](?:test|spec)\.\w+$|(?:^|\/)test_[^/]+\.py$|_test\.(?:go|py)$/i;
const HOLDS = /\b(?:test|it|describe|suite)(?:\.\w+)*\s*\(|^\s*(?:async\s+)?def test_|^func Test|\bassert\b/m;
const isTest = (f: string, text: string) => NAMED.test(f) && HOLDS.test(text);

function links(file: string, text: string): string[] {
  if (/\.py$/i.test(file)) return [...text.matchAll(/^[ \t]*from[ \t]+([\w.]+)[ \t]+import[ \t]+\(?([^)\n#]*)|^[ \t]*import[ \t]+([^\n#]+)/gm)].flatMap((m) => (m[1] ? [m[1], ...m[2]!.split(",").map((n) => `${m[1]!.replace(/\.$/, "")}.${n.trim().split(/\s/)[0]}`)] : m[3]!.split(",").map((n) => n.trim().split(/\s/)[0]!)));
  return [...text.matchAll(/(?:\bfrom|\bimport|\brequire\s*\(|\bimport\s*\()\s*["']([^"'\n]+)["']/g)].map((m) => m[1]!);
}
const tail = (f: string) => { const p = f.replace(/\.(?:[cm]?[jt]sx?|vue|svelte|py)$/i, "").split("/"); return (/^(?:index|__init__)$/.test(p.at(-1)!) ? p.at(-2) : p.at(-1)) ?? ""; };

/** The test files that load one of `changed`, directly or through other files. */
export function affected(changed: string[], files: string[], read: (f: string) => string): string[] {
  const code = files.filter((f) => CODE.test(f));
  if (code.length > 1500) return [];
  const byName = new Map<string, string[]>(), users = new Map<string, string[]>(), add = (m: Map<string, string[]>, k: string, v: string) => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };
  for (const f of code) add(byName, tail(f), f);
  for (const f of code) {
    const near = path.posix.dirname(f);
    if (/\.go$/i.test(f)) { for (const g of code) if (g !== f && /\.go$/i.test(g) && path.posix.dirname(g) === near) add(users, g, f); continue; }
    for (const l of new Set(links(f, read(f)))) {
      const last = /\.py$/i.test(f) ? l.split(".").at(-1)! : tail(path.posix.join(near, l));
      for (const g of byName.get(last) ?? []) if (g !== f && means(f, l, g)) add(users, g, f);
    }
  }
  const seen = new Set(changed), todo = [...changed];
  for (let f = todo.pop(); f !== undefined; f = todo.pop()) for (const u of users.get(f) ?? []) if (!seen.has(u)) { seen.add(u); todo.push(u); }
  return [...seen].filter((f) => isTest(f, read(f))).sort();
}

const STATIC = /\b(?:tsc|vue-tsc|eslint|biome|prettier|ruff|mypy|pyright|flake8|pylint|lint|vet|fmt|typecheck|type-check|build|clippy)\b/;
/** What a command left out of `tests`. Empty as well when nobody can say which tests it runs. */
function leftOut(command: string, tests: string[], read: (f: string) => string): { out: string[]; words: string[] } {
  const words = (command.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).slice(1).map((w) => w.replace(/^["']|["']$/g, "").replaceAll("\\", "/")).filter((w) => !w.startsWith("-") && /[/.*]/.test(w) && !/^\.\/?$|^\w+:\/\//.test(w));
  const bare = (w: string) => w.replace(/^\.\//, "").replace(/::.*$/, "").replace(/\/$/, ""), files = words.filter((w) => CODE.test(bare(w)));
  if (!words.length || files.some((w) => !NAMED.test(bare(w)) || (read(bare(w)) && !isTest(bare(w), read(bare(w)))))) return { out: STATIC.test(command) ? tests : [], words: [] }; // all of them, or a script that runs them
  const covers = (t: string) => words.some((w) => { const b = bare(w); return b.includes("*") ? new Bun.Glob(b).match(t) || new Bun.Glob(`**/${b}`).match(t) : t === b || t.endsWith(`/${b}`) || `/${t}`.includes(`/${b}/`) || (!CODE.test(b) && t.includes(b)); });
  return { out: tests.filter((t) => !covers(t)), words };
}
/** Tests that use what was changed and that none of these commands ran, with a command for them. null: nothing is missing. */
export function unrun(changed: string[], commands: string[], files: string[], read: (f: string) => string): { tests: string[]; command: string } | null {
  if (!commands.length || commands.some((c) => !STATIC.test(c) && !leftOut(c, ["\0"], read).out.length)) return null;
  const all = affected(changed, files, read), left = commands.reduce((rest, c) => leftOut(c, rest, read).out, all);
  if (!left.length) return null;
  const like = commands.find((c) => leftOut(c, all, read).words.length), words = like ? leftOut(like, all, read).words : [];
  let command = like ?? "";
  words.forEach((w, i) => { command = command.replace(new RegExp(`["']?${w.replace(/[.*+?^${}()|[\]\\/]/g, (c) => (c === "/" ? "[\\\\/]" : `\\${c}`))}["']?`), () => (i ? "" : left.slice(0, 12).join(" "))); });
  return { tests: left, command: command.replace(/\s+/g, " ").trim() };
}
