/**
 * After an edit that changes how a function is called, or what it returns: who uses it elsewhere. In Modulator's trials (PathGuided, Apache-2.0, see NOTICE)
 * small models that were told so right after the edit finished 20 of 30 tasks instead of 5, and 22 instead of 12 when a field of the result was gone.
 * By text and not by types, so it says nothing when in doubt. Written anew for tokencode.
 */
import path from "node:path";

const JS = /\.(?:[cm]?[jt]sx?|vue|svelte)$/i, PY = /\.py$/i, GO = /\.go$/i;
interface Fn { later: boolean; params: string[]; /** fields of the objects it returns; null: cannot be said */ keys: Set<string> | null }

/** The last letter of the text or comment that begins at `i`, or `i`. */
function past(t: string, i: number): number {
  const c = t[i]!, end = (n: number, more: number) => (n < 0 ? t.length : n + more);
  if (t.startsWith("//", i)) return end(t.indexOf("\n", i), 0);
  if (t.startsWith("/*", i)) return end(t.indexOf("*/", i + 2), 1);
  if (c !== '"' && c !== "'" && c !== "`") return i;
  for (let j = i + 1; j < t.length; j++) { if (t[j] === "\\") j++; else if (t[j] === c) return j; else if (t[j] === "\n" && c !== "`") break; }
  return i; // an apostrophe
}
/** Where the bracket at `i` closes. */
function close(t: string, i: number): number {
  for (let deep = 0; i < t.length; i++) {
    const to = past(t, i), c = t[i]!;
    if (to > i) i = to;
    else if ("([{".includes(c)) deep++;
    else if (")]}".includes(c) && !--deep) return i;
  }
  return -1;
}
/** What stands between the commas of a bracket. */
function pieces(t: string): string[] {
  const out: string[] = [];
  let from = 0;
  for (let i = 0; i <= t.length; i++) {
    if (i === t.length || t[i] === ",") { out.push(t.slice(from, i)); from = i + 1; }
    else if (past(t, i) > i) i = Math.min(t.length - 1, past(t, i));
    else if ("([{".includes(t[i]!)) { const e = close(t, i); if (e < 0) return [t]; i = e; }
  }
  return out.map((p) => p.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "").replace(/\s+/g, " ").trim()).filter(Boolean);
}
/** The fields of the objects that a function returns. */
function fields(body: string): Set<string> | null {
  const out = new Set<string>();
  for (const m of body.matchAll(/\breturn\s*\(?\s*\{|=>\s*\(\s*\{/g)) {
    const at = m.index! + m[0].length - 1, e = close(body, at);
    if (e < 0) return null;
    for (const p of pieces(body.slice(at + 1, e))) { const k = p.match(/^(?:async\s+|get\s+)?["']?([\w$]+)["']?\s*(?::|\(|$)/)?.[1]; if (!k) return null; out.add(k); } // ...rest and [computed]
  }
  return out;
}

/** The functions that stand at the left edge of a file. */
export function functionsOf(file: string, text: string): Map<string, Fn> {
  const out = new Map<string, Fn>(), t = text.replaceAll("\r\n", "\n");
  const all = JS.test(file) ? [/^(?:export\s+)?(?:default\s+)?(?<later>async\s+)?function\s*\*?\s*(?<name>[\w$]+)\s*(?:<[^>(]*>)?\(/gm, /^(?:export\s+)?(?:const|let|var)\s+(?<name>[\w$]+)\s*=\s*(?<later>async\s*)?(?:<[^>(]*>)?\(/gm]
    : PY.test(file) ? [/^(?<later>async\s+)?def\s+(?<name>\w+)\s*\(/gm] : GO.test(file) ? [/^(?<later>)func\s+(?<name>\w+)\s*\(/gm] : [];
  for (const re of all) for (const m of t.matchAll(re)) {
    const at = m.index! + m[0].length - 1, e = close(t, at);
    if (e < 0 || (m[0].includes("=") && !/^\s*(?::[^=\n]*)?=>/.test(t.slice(e + 1, e + 200)))) continue;
    const rest = t.slice(e), stop = rest.search(/\n(?=[^\s})\]])/), body = stop < 0 ? rest : rest.slice(0, stop);
    out.set(m.groups!.name!, { later: !!m.groups!.later, params: pieces(t.slice(at + 1, e)).filter((p) => p !== "*" && p !== "/"), keys: JS.test(file) ? fields(body) : null });
  }
  return out;
}

const q = (n: string) => n.replaceAll("$", "\\$");
/** What is left of an argument without its name: another name alone breaks nobody. */
const type = (p: string) => p.match(/^[\w$]+(.*)$/)?.[1] ?? null;
/** Can everybody who called the old one call the new one in the same way? */
function fits(a: Fn, b: Fn, named: boolean): boolean {
  if (a.later !== b.later || b.params.length < a.params.length) return false;
  return b.params.every((p, i) => (i < a.params.length ? p === a.params[i] || (!named && type(p) !== null && type(p) === type(a.params[i]!)) || (p.startsWith(a.params[i]!) && /^\s*(?:=|\?)/.test(p.slice(a.params[i]!.length))) : /[=?]|^\.\.\.|^\*/.test(p)));
}

/** What a file brings in from elsewhere: under which name it uses it, or `*` for the module as a whole. `out`: it only passes it on. */
interface Brought { from: string; name: string; local: string; out: boolean }
const names = (t: string) => t.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "").split(",").flatMap((p) => { const m = p.trim().match(/^(?:type\s+)?([\w$]+)(?:\s*(?:\bas\b|:)\s*([\w$]+))?/); return m ? [[m[1]!, m[2] ?? m[1]!] as const] : []; });
function brings(file: string, text: string): Brought[] {
  const out: Brought[] = [], add = (from: string, list: readonly (readonly [string, string])[], pass = false) => { for (const [name, local] of list) out.push({ from, name, local, out: pass }); };
  if (PY.test(file)) {
    for (const m of text.matchAll(/^[ \t]*from[ \t]+([\w.]+)[ \t]+import[ \t]+(?:\(([^)]*)\)|([^\n#]*))/gm)) { const list = names(m[2] ?? m[3]!); add(m[1]!, list); for (const [n, l] of list) add(n, [["*", l]]); } // `from . import geo`
    for (const m of text.matchAll(/^[ \t]*import[ \t]+([^\n#]+)/gm)) for (const p of m[1]!.split(",")) { const w = p.trim().match(/^([\w.]+)(?:\s+as\s+(\w+))?/); if (w) add(w[1]!, [["*", w[2] ?? w[1]!]]); }
    return out;
  }
  for (const m of text.matchAll(/\b(import|export)\s+(?:type\s+)?([\w$]+\s*,?\s*)?(?:\{([^}]*)\}|\*\s*(?:as\s+([\w$]+))?)?\s*from\s*["']([^"'\n]+)["']/g)) {
    const pass = m[1] === "export";
    if (m[2]) add(m[5]!, [["default", m[2].replace(/[\s,]/g, "")]], pass);
    if (m[3] !== undefined) add(m[5]!, names(m[3]), pass); else if (m[0].includes("*")) add(m[5]!, [["*", m[4] ?? "*"]], pass);
  }
  for (const m of text.matchAll(/(?:\{([^{}]*)\}|([\w$]+))\s*=\s*(?:await\s+import|require)\(\s*["']([^"'\n]+)["']\s*\)(?:\.([\w$]+))?/g)) add(m[3]!, m[1] !== undefined ? names(m[1]) : [[m[4] ?? "*", m[2]!]]);
  return out;
}
/** Does `from`, written in `file`, mean `target`? */
export function means(file: string, from: string, target: string): boolean {
  const bare = target.replace(/\.\w+$/, "").replace(/(?:^|\/)(?:index|__init__)$/, "");
  if (PY.test(file)) { const w = from.replace(/^\.+/, "").split(".").join("/"); return w ? bare === w || bare.endsWith(`/${w}`) : path.posix.dirname(file) === (bare || "."); }
  const plain = (x: string) => x.replace(/\.(?:[cm]?[jt]sx?|vue|svelte)$/, "").replace(/(?:^|\/)index$/, "");
  if (from.startsWith(".")) { const at = plain(path.posix.join(path.posix.dirname(file), from)); return (at === "." ? "" : at) === plain(target); }
  return /^[@~#]\//.test(from) && (`/${plain(target)}`).endsWith(`/${plain(from.slice(2))}`); // "@/money" in many projects
}

/** Functions of a file that cannot be used as before. */
export function altered(file: string, before: string, now: string): { name: string; gone: boolean; /** it is called differently, or gone */ other: boolean; /** fields that it no longer returns */ lost: string[] }[] {
  const is = functionsOf(file, now);
  return [...functionsOf(file, before)].flatMap(([name, a]) => {
    const b = is.get(name), gone = !b && !new RegExp(`(?<![\\w$])${q(name)}(?![\\w$])`).test(now), other = gone || (!!b && !fits(a, b, PY.test(file)));
    const lost = !other && b && a.keys && b.keys ? [...a.keys].filter((k) => !b.keys!.has(k)) : [];
    return other || lost.length ? [{ name, gone, other, lost }] : [];
  });
}

export interface Edit { path: string; before: string; now: string }
/** What the model should hear about edits of one step, or "". Files of the same step are left out: their author had them in mind. */
export function usersOf(edits: Edit[], files: string[], read: (f: string) => string): string {
  const same = new Set(edits.map((e) => e.path)), said: string[] = [], texts = new Map<string, string>(), all = new Map<string, Brought[]>();
  const get = (f: string) => { if (!texts.has(f)) texts.set(f, read(f)); return texts.get(f)!; }, bring = (f: string) => { if (!all.has(f)) all.set(f, brings(f, get(f))); return all.get(f)!; };
  for (const e of edits) {
    const kind = [JS, PY, GO].find((k) => k.test(e.path));
    if (!kind) continue;
    const code = files.filter((f) => f !== e.path && kind.test(f)).slice(0, 1500);
    for (const { name, gone, other, lost } of altered(e.path, e.before, e.now)) {
      const at: string[] = [];
      const main = new RegExp(`^export\\s+default\\s+(?:(?:async\\s+)?function\\s*\\*?\\s*)?${q(name)}(?![\\w$])`, "m").test(e.before);
      // where it can be fetched from: its own file, and files that pass it on
      const home: [string, string][] = [[e.path, name], ...(main ? [[e.path, "default"] as [string, string]] : [])];
      const from = (f: string) => bring(f).flatMap((i) => home.filter(([h, n]) => (i.name === n || i.name === "*") && means(f, i.from, h)).map(([, n]) => ({ ...i, name: i.name === "*" ? n : i.name, whole: i.name === "*" })));
      while (kind === JS && home.length < 20) {
        const size = home.length;
        for (const f of code) for (const i of from(f)) if (i.out) { const next = i.whole ? (i.local === "*" ? i.name : "") : i.local; if (next && !home.some(([h, x]) => h === f && x === next)) home.push([f, next]); }
        if (home.length === size) break;
      }
      for (const f of code) {
        if (same.has(f)) continue;
        const near = path.posix.dirname(f) === path.posix.dirname(e.path), called = kind !== GO ? from(f).filter((i) => !i.out).map((i) => (i.whole ? `${q(i.local)}(?:\\?)?\\.${q(i.name)}` : q(i.local)))
          : near ? [name] : /^[A-Z]/.test(name) && new RegExp(`"[^"\\n]*\\b${path.posix.basename(path.posix.dirname(e.path))}"`).test(get(f)) ? [`\\w+\\.${name}`] : [];
        if (!called.length) continue;
        const use = new RegExp(`(?<![\\w$]|(?<!\\.\\.)\\.)(?:${[...new Set(called)].join("|")})(?![\\w$]|:)`), lines = get(f).split("\n");
        let inside = false; // an import over several lines
        lines.forEach((l, i) => {
          const s = l.trim(), starts = /^(?:import|export)\s*(?:type\s*)?[{*\w]/.test(s) && !/^export\s+(?:default|async|function|const|let|var|class)\b/.test(s) || (kind === PY && /^from\s/.test(s)), skip = inside || starts;
          if (starts) inside = kind === PY ? /\([^)]*$/.test(s) : !/["']/.test(s) && /\{[^}]*$/.test(s); else if (inside) inside = kind === PY ? !s.includes(")") : !s.includes("}");
          if (skip || /^(?:\/\/|\*|\/\*|#)/.test(s) || /\brequire\(|=\s*await\s+import\(/.test(s)) return;
          if (other ? use.test(l.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""').replace(kind === PY ? /#.*$/ : /\/\/.*$/, "")) : lost.some((k) => new RegExp(`\\.${q(k)}(?![\\w$])|\\{[^}]*(?<![\\w$])${q(k)}(?![\\w$])[^}]*\\}\\s*=`).test(l))) at.push(`${f}:${i + 1}: ${s.slice(0, 140)}`);
        });
      }
      if (!at.length) continue;
      const what = gone ? `\`${name}\` is gone from ${e.path}` : other ? `\`${name}\` is called differently now` : `\`${name}\` no longer returns ${lost.map((k) => `\`${k}\``).join(", ")}`;
      said.push(`${what}, but these places still use it as before:\n${at.slice(0, 10).join("\n")}${at.length > 10 ? `\n(and ${at.length - 10} more)` : ""}`);
    }
  }
  return said.slice(0, 4).join("\n");
}
