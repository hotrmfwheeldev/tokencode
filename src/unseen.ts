/**
 * Parts of a file that a model changed without having seen them. Large files are shown in pieces, so a model adds something to one method and never learns that
 * `reset()` further down has to know it as well. In Modulator's trial (PathGuided, Apache-2.0, see NOTICE) naming such places took small models from 9 to
 * 23 of 30 tasks. Written anew for tokencode.
 */
import { altered } from "./callers";
import { heads } from "./tools/near";

const CODE = /\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|java|kts?|cs|php|dart|swift)$/i;

/** What stood in the chat, whether read or written: every two lines that follow each other, as `this.size = 0;` alone stands in many places. */
export class Shown {
  private pairs = new Set<string>();
  add(text: string): void { let last = ""; for (const l of text.split("\n")) { const t = Shown.bare(l); if (t) { this.pairs.add(`${last}\n${t}`); last = t; } } }
  /** For every line, whether it has not been shown. */
  hidden(lines: string[]): boolean[] {
    const all = lines.map((l) => l.trim()), out = all.map(() => false), at = all.flatMap((l, i) => (l ? [i] : []));
    at.forEach((i, k) => { const near = (a?: number, b?: number) => a !== undefined && b !== undefined && this.pairs.has(`${all[a]}\n${all[b]}`); out[i] = !near(at[k - 1], i) && !near(i, at[k + 1]); });
    return out;
  }
  /** Without the number in front (`12 | `, `src/a.ts:12: `), or the sign of a diff. */
  private static bare = (l: string) => l.replace(/^\s*\d+\s?\| ?|^[^\s:]+:\d+[:-] ?|^[+-](?=\s)/, "").trim();
}

const WRITES = String.raw`(?:\[[^\]]*\])*(?:\.\w+)*\s*(?:(?:[-+*/%|&^]|\*\*|\|\||&&|\?\?|<<|>>)?=(?![=>])|\+\+|--)|(?:\[[^\]]*\])*\.(?:push|pop|shift|unshift|splice|set|add|delete|clear|append|remove|update|insert|extend|discard|sort|reverse|fill)\(`;
const FIELD = /(?:\bthis\.|\bself\.|\$this->|@)(#?\w+)(?![\w(]|\s*\()/g;
const fields = (l: string) => [...l.matchAll(FIELD)].map((m) => ({ name: m[1]!, writes: new RegExp(`^(?:${WRITES})`).test(l.slice(m.index! + m[0].length)) || /(?:\+\+|--|\bdelete\s+)$/.test(l.slice(0, m.index!)) }));

/** What the model should hear about its edit of `file`, or "". */
export function unseen(file: string, before: string, now: string, shown: Shown): string {
  if (!CODE.test(file)) return "";
  const lines = now.replaceAll("\r\n", "\n").split("\n"), was = before.replaceAll("\r\n", "\n").split("\n"), hidden = shown.hidden(lines);
  if (hidden.filter(Boolean).length < 12) return "";
  const count = (all: string[]) => { const m = new Map<string, number>(); for (const l of all) m.set(l.trim(), (m.get(l.trim()) ?? 0) + 1); return m; }, old = count(was), cur = count(lines);
  const fresh = lines.map((l) => (old.get(l.trim()) ?? 0) < cur.get(l.trim())!), at = heads(lines), touched = new Set(at.filter((_, i) => fresh[i])), partly = new Set(at.filter((_, i) => hidden[i]));
  const plain = (l: string) => l.replace(/\/\/.*$|^\s*(?:#|\*).*$/, ""), said: string[] = [];

  // fields that were written on a changed line; of a new field, those beside it
  const known = new Set(was.flatMap((l) => fields(plain(l)).map((f) => f.name))), names = new Set<string>(), beside = new Set<string>();
  const changed = [...lines.filter((_, i) => fresh[i]), ...was.filter((l) => (cur.get(l.trim()) ?? 0) < old.get(l.trim())!)];
  for (const f of changed.flatMap((l) => fields(plain(l)))) if (f.writes) names.add(f.name);
  if ([...names].some((n) => !known.has(n))) lines.forEach((l, i) => { if (touched.has(at[i]!) && at[i]! >= 0) for (const f of fields(plain(l))) if (f.writes && !names.has(f.name)) beside.add(f.name); });
  const spots = new Map<number, { all: Set<string>; writes: boolean }>();
  if (names.size) lines.forEach((l, i) => {
    if (!partly.has(at[i]!) || at[i]! < 0 || touched.has(at[i]!)) return;
    for (const f of fields(plain(l))) if (names.has(f.name) || beside.has(f.name)) { const s = spots.get(at[i]!) ?? { all: new Set<string>(), writes: false }; s.all.add(f.name); s.writes ||= f.writes; spots.set(at[i]!, s); }
  });
  // a method that only reads a field beside the new one has little to do with it
  const good = [...spots].filter(([, s]) => [...s.all].some((n) => names.has(n)) || (s.writes && s.all.size > 0)).sort(([a, x], [b, y]) => Number(y.writes) - Number(x.writes) || a - b);
  const title = (i: number) => `\`${lines[i]!.trim().replace(/\s*[{:]$/, "").slice(0, 90)}\``, word = (n: Iterable<string>) => [...n].slice(0, 6).map((x) => `\`${x}\``).join(", ");
  if (good.length) said.push(`You changed what is kept in ${word(names)} of ${file}. These places use ${[...beside].length ? "it, or what is kept beside it," : "it"} too, and you have not seen them yet:\n${good.slice(0, 6).sort(([a], [b]) => a - b).map(([i, s]) => `line ${i + 1}, ${title(i)}: ${word(s.all)}`).join("\n")}${good.length > 6 ? `\n(and ${good.length - 6} more)` : ""}`);

  for (const a of altered(file, before, now)) {
    const use = new RegExp(`(?<![\\w$.])${a.name.replaceAll("$", "\\$")}\\s*\\(`), on = a.lost.length ? [] : lines.flatMap((l, i) => (hidden[i] && !fresh[i] && use.test(plain(l)) ? [`${i + 1}: ${l.trim().slice(0, 140)}`] : []));
    if (on.length) said.push(`\`${a.name}\` ${a.gone ? "is gone" : "is called differently now"}, but ${file} still uses it as before in lines you have not seen:\n${on.slice(0, 8).join("\n")}${on.length > 8 ? `\n(and ${on.length - 8} more)` : ""}`);
  }
  return said.length ? `${said.join("\n")}\nRead them and change what no longer fits.` : "";
}
