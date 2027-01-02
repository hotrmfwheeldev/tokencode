/**
 * What a call that failed was probably meant for. A small model that only hears "not found" often spends its next steps on guessing.
 * Modulator (PathGuided, Apache-2.0, see NOTICE) measured each of these with small models, 30 tasks each: showing the lines an edit missed,
 * 12 tasks done without and 29 with it; naming the functions around several matches, 12 and 25; names like the one searched for, 22 and 28.
 * Written anew for tokencode. Nothing here asks a model, and nothing is changed.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { DECL } from "./extra";
import { SKIP_DIRS, SKIP_EXT } from "./search";

const MOST_FILES = 4000;
/** The project's files with / in their paths, without what was installed or built. */
export async function projectFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, at: string, depth: number): Promise<void> => {
    if (depth > 12 || out.length >= MOST_FILES) return;
    for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) await walk(path.join(dir, e.name), `${at}${e.name}/`, depth + 1); }
      else if (e.isFile() && !SKIP_EXT.has(path.extname(e.name).toLowerCase()) && out.length < MOST_FILES) out.push(at + e.name);
    }
  };
  await walk(root, "", 0);
  return out;
}

const DULL = new Set("src lib app test tests spec index main export import from function async const let var class return def self this get set new make create build handle process check update value data item items list true false null the and for with not are all any use".split(" "));
/** invoiceReconciler, reconcile-invoice and RECONCILE_INVOICE have the same parts. */
const partsOf = (text: string) => [...new Set(text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !DULL.has(w) && !/^\d+$/.test(w)))];
const stem = (w: string) => w.slice(0, 4);
/** What has most parts in common with `wanted`, where a rare part says more than a frequent one. */
function alike<T>(wanted: string, all: { item: T; text: string }[], most: number): T[] {
  const want = partsOf(wanted), docs = all.map((d) => ({ item: d.item, parts: partsOf(d.text) })), seen = new Map<string, number>();
  if (!want.length) return [];
  for (const d of docs) for (const s of new Set(d.parts.map(stem))) seen.set(s, (seen.get(s) ?? 0) + 1);
  const weight = (w: string) => Math.log(1 + docs.length / (seen.get(stem(w)) ?? docs.length)), full = want.reduce((n, w) => n + (seen.has(stem(w)) ? weight(w) : 1), 0);
  return docs.map((d) => ({ item: d.item, n: want.reduce((n, w) => n + (d.parts.includes(w) ? 1.25 * weight(w) : d.parts.some((p) => stem(p) === stem(w)) ? weight(w) : 0), 0) / full, long: d.parts.length }))
    .filter((d) => d.n >= 0.35).sort((a, b) => b.n - a.n || a.long - b.long).slice(0, most).map((d) => d.item);
}

const noEnd = (f: string) => f.replace(/(?:\.d)?\.\w+$/, "");
/** For a file that is not there: where it may be instead. `wanted` is relative to the project. */
export function whereIs(wanted: string, files: string[]): string {
  const w = wanted.replaceAll("\\", "/").replace(/^\.?\//, ""), base = path.posix.basename(w).toLowerCase(), name = noEnd(base), low = (f: string) => path.posix.basename(f).toLowerCase();
  const shared = (f: string) => { const a = w.toLowerCase().split("/"), b = f.toLowerCase().split("/"); return a.filter((p) => b.includes(p)).length; }, near = (fs: string[]) => fs.sort((a, b) => shared(b) - shared(a) || a.length - b.length).slice(0, 6);
  const same = files.filter((f) => low(f) === base), kin = same.length ? same : files.filter((f) => noEnd(low(f)) === name || (/^index\.\w+$/.test(low(f)) && path.posix.basename(path.posix.dirname(f)).toLowerCase() === name));
  if (kin.length === 1) return `. It is at ${kin[0]}.`;
  if (kin.length) return `. Files with that name: ${near(kin).join(", ")}.`;
  const like = alike(noEnd(path.posix.basename(w)), files.map((f) => ({ item: f, text: noEnd(path.posix.basename(f)) })), 6);
  if (like.length) return `. Similar: ${like.join(", ")}.`;
  let dir = path.posix.dirname(w);
  while (dir !== "." && !files.some((f) => f.startsWith(`${dir}/`))) dir = path.posix.dirname(dir);
  const at = dir === "." ? "" : `${dir}/`, here = [...new Set(files.filter((f) => f.startsWith(at)).map((f) => f.slice(at.length).replace(/\/.*/, "/")))];
  return here.length ? `. ${at ? `${dir} has` : "The project has"}: ${here.slice(0, 20).join(", ")}${here.length > 20 ? `, and ${here.length - 20} more` : ""}.` : "";
}

const CODE = /\.(?:[cm]?[jt]sx?|py|rb|php|go|rs|java|kts?|cs|swift|c|cc|cpp|h|hpp|lua|vue|svelte|scala|ex|exs|dart|zig)$/i;
/** For a search without a result: what is declared under a similar name. */
export async function akin(root: string, pattern: string, files: string[]): Promise<string> {
  if (partsOf(pattern.replace(/\\[a-zA-Z]/g, " ")).length === 0) return "";
  const all: { item: string; text: string }[] = [];
  for (const f of files.filter((f) => CODE.test(f)).slice(0, 1500)) {
    const text = await fsp.readFile(path.join(root, f), "utf8").catch(() => "");
    if (text.length > 400_000) continue;
    text.split("\n").forEach((l, i) => { if (l.length < 400 && DECL.test(l) && !/^\s*#/.test(l)) { const t = l.trim().replace(/\s*\{\s*$/, ""); all.push({ item: `${f}:${i + 1}: ${t.slice(0, 140)}`, text: t.replace(/=>.*|=\s.*/, "").slice(0, 160) }); } });
  }
  const like = alike(pattern.replace(/\\[a-zA-Z]/g, " "), all, 8);
  return like.length ? `\nDeclared under similar names:\n${like.join("\n")}` : "";
}

/** The lines that look most like `old`, when none is exactly as in it: names were changed since, or the model remembers it wrongly. */
export function resembling(text: string, old: string): [number, number] | null {
  const lines = text.split("\n"), words = (t: string) => t.match(/[A-Za-z_$][\w$]*|\d+/g) ?? [], want = [...new Set(words(old))], size = Math.min(lines.length, old.trim().split("\n").length + 1);
  if (want.length < 4 || lines.length > 20_000) return null;
  const index = new Map(want.map((w, i) => [w, i])), has = lines.map((l) => [...new Set(words(l).flatMap((w) => index.get(w) ?? []))]), often = want.map(() => 0);
  for (const h of has) for (const i of h) often[i]!++;
  const weight = often.map((n) => 1 / Math.sqrt(Math.max(1, n))), full = weight.reduce((a, b) => a + b, 0), count = want.map(() => 0), score: number[] = [];
  let now = 0;
  has.forEach((h, i) => {
    for (const w of h) if (!count[w]!++) now += weight[w]!;
    if (i >= size) for (const w of has[i - size]!) if (!--count[w]!) now -= weight[w]!;
    if (i >= size - 1) score.push(now / full);
  });
  const best = score.reduce((b, s, i) => (s > score[b]! + 1e-9 ? i : b), 0), other = Math.max(0, ...score.filter((_, i) => Math.abs(i - best) >= size));
  return score[best]! >= 0.5 && score[best]! - other >= 0.05 ? [best, best + size] : null;
}

/** Files that have these lines, when the one that was to be edited does not. */
export async function holding(root: string, old: string, files: string[], not: string): Promise<string[]> {
  const out: string[] = [];
  if (old.trim().length < 12) return out;
  for (const f of files.filter((f) => f !== not).slice(0, 1500)) {
    if ((await fsp.readFile(path.join(root, f), "utf8").catch(() => "")).replaceAll("\r\n", "\n").includes(old) && out.push(f) > 3) break;
  }
  return out;
}

/** What DECL leaves out, as it would make every list long: methods, and functions in a constant. */
const METHOD = /^\s*(?:(?:public|private|protected|static|async|override|get|set|final|virtual|inline)\s+)*(?!\s*(?:if|for|while|switch|catch|else|do|return|with|function)\b)[\w$#<>:*&\s]*[\w$]\s*\([^;]*\)[^;=]*\{\s*$|^\s*(?:const|let|var)\s+[\w$]+\s*=\s*(?:async\s*)?(?:function\b|\([^;]*=>|\w+\s*=>)/;
const begins = (l: string) => !/^\s*#/.test(l) && (DECL.test(l) || METHOD.test(l));
/** For every line the one where the function that holds it begins, or -1. */
export function heads(lines: string[]): number[] {
  const open: [number, number][] = [];
  return lines.map((l, i) => {
    if (!l.trim()) return open.at(-1)?.[1] ?? -1;
    const deep = l.match(/^\s*/)![0].length, closes = /^\s*[})\]]/.test(l);
    while (open.length && (closes ? open.at(-1)![0] > deep : open.at(-1)![0] >= deep)) open.pop();
    const own = open.at(-1)?.[1] ?? -1;
    if (begins(l) && !/^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?(?:class|interface|enum|type|module|struct|trait|impl)\b/.test(l)) { open.push([deep, i]); return i; }
    return own;
  });
}
/** For an edit that fits several places: each with the function it is in, and enough lines around it to be the only one. */
export function places(text: string, old: string): string {
  const lines = text.split("\n"), at: number[] = [], n = old.split("\n").length;
  for (let i = text.indexOf(old); i >= 0 && at.length < 6; i = text.indexOf(old, i + old.length)) at.push(text.slice(0, i).split("\n").length - 1);
  if (at.length > 5) return "";
  const indent = (l: string) => l.match(/^\s*/)![0].length, once = (t: string) => text.indexOf(t) === text.lastIndexOf(t), owns = new Set<string>();
  const shown = at.map((l, k) => {
    let d = l - 1, from = l, to = Math.min(lines.length, l + n);
    const deep = indent(lines.slice(l, to).find((x) => x.trim()) ?? "");
    while (d >= 0 && !(begins(lines[d]!) && indent(lines[d]!) < deep)) d--;
    for (let more = 0; more < 14 && !once(lines.slice(from, to).join("\n")); more++) if (from > 0 && (more % 2 === 0 || to >= lines.length)) from--; else if (to < lines.length) to++;
    const own = lines.slice(from, to).join("\n");
    owns.add(own);
    return once(own) ? `${k + 1}. line ${l + 1}${d >= 0 ? `, in \`${lines[d]!.trim().replace(/\s*\{$/, "").slice(0, 120)}\`` : ""}:\n${own}` : null;
  });
  const all = shown.join("\n");
  return shown.includes(null) || owns.size < at.length || all.length > 4000 ? "" : `\nThe places, each with enough lines to be the only one. Copy old_string from the one you mean:\n${all}`;
}
