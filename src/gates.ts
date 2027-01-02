/**
 * What has to be right before a task may end. The model is asked nothing and told nothing while all is well, so a task that goes
 * well takes no longer.
 *
 * The rules follow Modulator by PathGuided (https://github.com/PathGuided/modulator, Apache-2.0, see NOTICE): a check that passed
 * and now fails, edits that nothing has checked, leftovers in the changed files, files that were cut off, and the commands that
 * count as a check. Written anew for tokencode, which can also run a check again by itself.
 */
import path from "node:path";
import { usersOf } from "./callers";
import { unrun } from "./tests";
import { Shown, unseen } from "./unseen";
import { broken, looseEnds } from "./swarm";
import { lineDiff } from "./tools/diff";
import type { ToolResult } from "./types";

/** A file as it was before the task (null: it is new) and as it is now (null: it is gone). */
export interface Change { path: string; before: string | null; now: string | null }

// ---------------------------------------------------------------- commands that check something

const VIA = String.raw`(?:(?:npx|bunx|pnpx)(?:\s+-\S+)*\s+|(?:npm|pnpm|yarn|bun)\s+(?:exec|x)\s+(?:--\s+)?|(?:uv|poetry|pipenv|hatch|bun)\s+run\s+|(?:\S*[\\/])?(?:python[\d.]*|py)(?:\.exe)?(?:\s+-(?!m\b)\S+)*\s+-m\s+)?(?:\S*[\\/])?`;
const CHECKS = new RegExp(`^(?:${[
  String.raw`(?:npm|pnpm|yarn|bun)\s+(?:run\s+|run-script\s+)?(?:test|lint|check|type-?check|types|build|verify|validate)(?![\w:.-]*(?:serve|watch|dev))[\w:.-]*`,
  String.raw`${VIA}(?:pytest|unittest|tox|nox|ruff(?:\s+check)?|mypy|pyright|flake8|pylint|jest|vitest|mocha|ava|tap|eslint|tsc|vue-tsc|svelte-check|biome|stylelint|phpunit|pest|rspec|rubocop|ctest|playwright\s+test|cypress\s+run|prettier\s+(?:-c|--check)|tsx\s+--test)`,
  String.raw`(?:node|bun|deno)(?:\s+-\S+)*\s+(?:run\s+)?\S*[._-](?:test|spec)\.[cm]?[jt]sx?`, String.raw`(?:node|bun|deno)(?:\s+run)?\s+\S*\btests?[\\/]\S+\.[cm]?[jt]sx?`,
  String.raw`node(?:\s+-\S+)*\s+--(?:test|check)`, String.raw`deno\s+(?:test|check|lint)`, String.raw`(?:\S*[\\/])?(?:python[\d.]*|py)(?:\.exe)?\s+(?:-\S+\s+)*(?:\S*[\\/])?(?:tests?|test_\w+|\w+_test)\.py`,
  String.raw`cargo\s+(?:test|check|build|clippy|nextest)`, String.raw`go\s+(?:test|vet|build)`, String.raw`(?:dotnet|swift)\s+(?:test|build)`, String.raw`mix\s+(?:test|compile)`, String.raw`zig\s+build`, String.raw`php\s+-l`,
  String.raw`(?:\S*[\\/])?(?:gradlew?|mvnw?)(?:\.bat|\.cmd)?\s(?:.*\s)?(?:test|check|build|verify|package|compile)`, String.raw`make(?:\s+(?:test|tests|check|lint|build|all))?(?=\s*$)`,
].join("|")})(?=\\s|$)`, "i");
/** These only print or choose what is seen of it. */
const SHOWS = /^(?:cd|chdir|pushd|echo|printf|cat|type|tail|head|grep|findstr|find|sort|wc|tee|more|set|export|sed\s+-n|Select-\w+|Out-\w+|rem|true|:)\b/i;
const LOOKS = /^(?:cd|chdir|ls|dir|pwd|cat|type|tail|head|grep|rg|find|findstr|tree|wc|stat|file|which|where|echo|sed\s+-n|git\s+(?:status|diff|log|show|branch|ls-files|blame|grep))\b/i;

/** What of a command checks the work: its name, whether the exit code speaks for it, and whether running it once more does nothing else. */
export function checkIn(command: string): { name: string; sure: boolean; again: boolean } | null {
  const text = command.replace(/\\\r?\n/g, " ").replace(/\s*(?:\d?>&\d|(?:\d|&)?>{1,2}\s*(?:\/dev\/null|nul)\b)/gi, "");
  const bits = text.match(/(?:"(?:\\.|[^"\\])*"|'[^']*'|[^;&|\n"'])+|[;&|\n]+/g) ?? [], does: string[] = [], links: string[] = [];
  for (const b of bits) {
    if (/^[;&|\n]+$/.test(b)) { if (does.length) links[does.length - 1] = b.trim() || ";"; }
    else if (b.trim()) does.push(b.trim().replace(/^(?:\w+=\S*\s+)+|^(?:time|call|env)\s+/g, "").replace(/^(?:\w+=\S*\s+)+/, "").replace(/^timeout\s+\S+\s+/, "").replace(/\s+/g, " "));
  }
  const is = does.map((d) => CHECKS.test(d) && !/\s(?:--watch(?:All)?(?!=false)|-w|--help|--version|--init)\b/.test(d)), first = is.indexOf(true), last = is.lastIndexOf(true);
  if (first < 0) return null;
  return {
    name: does.slice(first, last + 1).map((d, i, all) => (i < all.length - 1 ? `${d} ${links[first + i] ?? "&&"} ` : d)).join(""),
    sure: links.slice(first, does.length - 1).every((l) => l === "&&"),
    again: does.every((d, i) => is[i] || SHOWS.test(d)) && !links.some((l) => l === "&"),
  };
}

const NO_RUN = /is not recognized as an internal or external command|command not found|missing script:|no module named (?:pytest|unittest|mypy|ruff|tox|nox|flake8|pylint)|could not determine executable|no test(?:s| files?| suites?)? (?:found|matching|matched|were found)|no tests? ran|no such file or directory.*package\.json|could not read package\.json|no test specified/i;
const FAILS = /(?:^|[^\w.])[1-9]\d* (?:tests? |specs? |suites? |checks? |type )?(?:failed|failing|failures?|fail|errors?)\b|^\s*(?:not ok\b|FAIL(?:ED|URES!?)?\b|✗|✖|\(fail\))|error TS\d+|\b(?:fail(?:ed|ures)?|errors)[:=]\s*[1-9]|^# fail [1-9]|^error(?:\[\w+\])?:|^BUILD FAILED|^Traceback \(/im;
const PASSES = /(?:^|[^\w.])[1-9]\d* (?:tests? |specs? |suites? )?(?:passed|passing|pass)\b|^# pass [1-9]|^(?:ok|OK)\b|^BUILD SUCCESS|^test result: ok/m;
/** Whether a check passed. null: it did not really run, or nobody can tell. */
export function verdict(sure: boolean, exit: number | null | undefined, output: string): boolean | null {
  if (exit === 127 || exit === 126 || exit === 9009 || NO_RUN.test(output)) return null;
  if (sure && typeof exit === "number") return exit === 0;
  return FAILS.test(output) ? false : PASSES.test(output) ? true : null;
}

// ---------------------------------------------------------------- what a changed file says about itself

const NOTE = String.raw`(?:\/\/|#|\/\*+|<!--|\{\/\*|--|;|\*)\s*`;
const GAPS: [RegExp, (line: string) => string][] = [
  [/^<{7}(?: |$)|^>{7}(?: |$)/, () => "is a conflict marker"],
  [new RegExp(String.raw`${NOTE}(?:\.{3}|…)\s*\(?(?:the |your )?(?:rest|existing|remaining|previous|other|same|unchanged|more|keep|code|all|etc)\b`, "i"), (l) => `says "${l}" where the code itself belongs`],
  [new RegExp(String.raw`${NOTE}\(?(?:the )?(?:(?:rest|remainder) of (?:the|your|this) (?:\w+ )?(?:code|file|functions?|methods?|class|logic|script|implementation|styles?)|(?:existing|previous|original|other) (?:code|functions?|methods?|logic|styles?|implementation)(?: (?:goes|here|stays|remains|unchanged|above|below)|\s*(?:\.{3}|…|\*\/|-->|$))|(?:your|add|insert|put|implement)\s+(?:the |your |actual |real )?(?:\w+ )?(?:code|logic|implementation)(?: goes)? here)`, "i"), (l) => `says "${l}" where the code itself belongs`],
  [new RegExp(String.raw`${NOTE}(?:TODO|FIXME)\b:?\s*(?:\(\w+\):?\s*)?(?:implement|finish|complete|add (?:the|actual|real)|write|fill in|handle)\b`, "i"), (l) => `still says "${l}"`],
  [/throw new Error\(\s*["'`](?:not (?:yet )?implemented|todo)\b|\bunimplemented!\(|\btodo!\(/i, () => "throws an error because it is not implemented"],
];
const ONLY = /\b(?:describe|it|test|suite|context)\.only\s*\(|^\s*(?:fdescribe|fit)\s*\(/;
const TESTS = /(?:^|\/)(?:tests?|__tests__|specs?)\/|[._-](?:test|spec)\.\w+$|(?:^|\/)test_[^/]+\.py$/i, LEFT = /\.(?:orig|rej|bak)$|~$/, PROSE = /\.(?:md|mdx|txt|rst|adoc|log|csv|svg)$/i;

/** Gaps and leftovers that were not there before the task. */
export function leftovers(changes: Change[]): string[] {
  const out: string[] = [];
  for (const c of changes) {
    if (c.now === null) continue;
    if (c.before === null && LEFT.test(c.path)) out.push(`${c.path} looks like a leftover copy.`);
    if (PROSE.test(c.path)) continue;
    const old = new Set((c.before ?? "").split("\n").map((l) => l.trim()));
    c.now.split("\n").forEach((line, i) => {
      const l = line.trim();
      if (!l || l.length > 400 || old.has(l)) return;
      const gap = GAPS.find(([re]) => re.test(l) && !(TESTS.test(c.path) && /throw/.test(re.source))) ?? (TESTS.test(c.path) && ONLY.test(l) ? ([ONLY, () => "runs only this one test and skips all others"] as const) : null);
      if (gap) out.push(`${c.path} line ${i + 1} ${gap[1](l.slice(0, 80))}.`);
    });
  }
  return out.slice(0, 8);
}

/** In files whose language Bun cannot read: a text that ends in the middle of something. Silent when in doubt. */
export function cutOff(file: string, text: string): string | null {
  const kind = path.posix.extname(file).slice(1).toLowerCase(), t = text.trimEnd();
  if (!t) return null;
  if (/^html?$/.test(kind)) {
    for (const tag of ["script", "style"]) if ((t.match(new RegExp(`<${tag}\\b`, "gi"))?.length ?? 0) > (t.match(new RegExp(`</${tag}\\s*>`, "gi"))?.length ?? 0)) return `${file} ends inside <${tag}>, so it was cut off.`;
    return /<html\b/i.test(t) && !/<\/html\s*>/i.test(t) && !/<\/body\s*>/i.test(t) && /<body\b/i.test(t) ? `${file} has no </body> or </html>, so it was probably cut off.` : null;
  }
  const hash = /^(?:py|rb)$/.test(kind), slash = /^(?:css|scss|less|java|cs|go|c|cc|cpp|h|hpp|kt|swift|php)$/.test(kind);
  if (!hash && !slash) return null;
  let open = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t[i]!;
    if (hash ? c === "#" : slash && t.startsWith("//", i) && !/^(?:css)$/.test(kind)) { i = t.indexOf("\n", i); if (i < 0) break; }
    else if (slash && t.startsWith("/*", i)) { i = t.indexOf("*/", i + 2) + 1; if (!i) return `${file} ends inside a comment, so it was cut off.`; }
    else if (kind === "py" && /^(?:"""|''')/.test(t.slice(i, i + 3))) { i = t.indexOf(t.slice(i, i + 3), i + 3) + 2; if (i < 2) return `${file} ends inside a text in triple quotes, so it was cut off.`; }
    else if (c === '"' || c === "'" || c === "`") {
      if (kind === "rb" || (c === "`" && kind !== "go")) return null;
      if (kind === "go" && c === "`") { i = t.indexOf("`", i + 1); if (i < 0) return null; continue; }
      let j = i + 1;
      while (j < t.length && t[j] !== c && t[j] !== "\n") j += t[j] === "\\" ? 2 : 1;
      if (t[j] !== c) return null; // an apostrophe, or something this does not know
      i = j;
    } else if ("([{".includes(c)) open++;
    else if (")]}".includes(c) && --open < 0) return null;
  }
  return open > 0 ? `${file} ends with ${open === 1 ? "a bracket" : `${open} brackets`} still open, so it was cut off or one is missing.` : null;
}
/** Syntax errors in one file. */
export const faults = (file: string, text: string): string[] => { const b = broken([file], () => text), c = b.length ? null : cutOff(file, text); return c ? [c] : b; };

// ---------------------------------------------------------------- the gate

interface Proof { name: string; ok: boolean; /** passed at some time */ green: boolean; /** the edits it has seen */ at: number; args: Record<string, unknown>; ms: number; again: boolean; /** the last lines of what it printed */ said: string; /** ran in this task */ now: boolean; /** the changed files as they were when it last passed */ had?: Map<string, string | null> }
export interface Hold { /** for the model */ told: string; /** for the user */ said: string }
/** What a project's checks said. It outlives a task: a check that passed an hour ago still has to. */
export class Proofs {
  all = new Map<string, Proof>();
  /** Goes up with every edit. */
  rev = 0;
}

/** Longest time that checks are run again without the model having asked for it, all together. */
const WAIT = 60_000;
const end = (t: string, most = 3000) => (t.length > most ? `[…]\n${t.slice(-most).replace(/^[^\n]*\n/, "")}` : t);
const list = (lines: string[]) => lines.map((l) => `- ${l}`).join("\n");
const Aa = (s: string) => s[0]!.toUpperCase() + s.slice(1);

export class Gates {
  private holds = new Map<string, { n: number; rev: number }>();
  private jobs = new Map<string, { args: Record<string, unknown>; rev: number }>();
  /** Edits of this task, and the last one that anything was run after. */
  private edits = 0;
  private ranAt = -1;
  private singles = 0;
  private reminded = 0;
  private sedded = false;
  /** Still wrong at the end, for the user. */
  open: string[] = [];

  constructor(private t: {
    proofs: Proofs;
    /** 0 to 3, as `thorough()` says */
    level: number;
    /** this agent writes some files only, while others write the rest */
    part?: boolean;
    changes(): Change[];
    /** what stood in this chat so far */
    shown?: Shown;
    /** every file of the project */
    files(): Promise<string[]>;
    read(file: string): string;
    exists(file: string): boolean;
    /** runs a command as the model would */
    run(args: Record<string, unknown>): Promise<ToolResult>;
    /** the project's own check, if it has one that nobody has run yet */
    known?(): string;
  }) { this.shown = t.shown ?? new Shown(); for (const p of t.proofs.all.values()) p.now = false; }

  /** What a step did. Returns what the model should read with each result, "" mostly. */
  after(steps: { name: string; args: any; result: ToolResult; cut?: boolean }[]): string[] {
    for (const { name, args, result } of steps) {
      if (name === "edit_file") for (const k of ["content", "new_string", "replacement", "old_string"]) if (typeof args?.[k] === "string") this.shown.add(args[k]);
      if (name !== "outline") this.shown.add(result.output);
    }
    const said = steps.map(({ name, args, result, cut }) => {
      if (name === "edit_file") return this.edited(result, !!cut);
      if (name === "run_shell" && typeof args?.command === "string") {
        const id = result.meta?.jobId;
        if (result.meta?.background) { this.jobs.set(String(id), { args, rev: this.t.proofs.rev }); this.ranAt = this.edits; return ""; }
        return this.ran(args, result);
      }
      return "";
    });
    const look = steps.length === 1 && /^(?:read_file|search_code|list_files|outline)$/.test(steps[0]!.name) && steps[0]!.result.ok;
    this.singles = look ? this.singles + 1 : 0;
    if (this.singles >= 4 && this.reminded < 2) {
      this.singles = -4;
      this.reminded++;
      said[0] += "\n\n[You make one call per response. Write one line that names every file and search you still need, then send all those calls together in one response.]";
    }
    return said;
  }

  /** Reads files for a second at most: in a large project on a slow disk, a hint is not worth a longer wait. What is not read counts as empty. */
  private brisk(most = 1000): (f: string) => string { const until = performance.now() + most; return (f) => (performance.now() < until ? this.t.read(f) : ""); }
  private shown: Shown;
  private told = new Set<string>();
  /** The files as they were when `users()` looked last. */
  private seen = new Map<string, string>();
  /** Edits of one step that change how a function is used: where it is used elsewhere. And what the model has not seen of the files it changed. */
  async users(steps: { name: string; result: ToolResult }[]): Promise<string> {
    const files = new Set(steps.flatMap(({ name, result: r }) => (name === "edit_file" && r.ok && !r.meta?.unchanged && r.meta?.path ? [String(r.meta.path).replaceAll("\\", "/")] : [])));
    if (!files.size) return "";
    const edits = this.t.changes().flatMap((c) => {
      const before = this.seen.get(c.path) ?? c.before;
      if (!files.has(c.path) || c.now === null) return [];
      this.seen.set(c.path, c.now);
      return before === null || before === c.now || faults(c.path, c.now).length ? [] : [{ path: c.path, before, now: c.now }];
    });
    const said = edits.length && !this.t.part ? usersOf(edits, await this.t.files(), this.brisk()) : "";
    const more = edits.map((e) => unseen(e.path, e.before, e.now, this.shown)).filter((u) => u && !this.told.has(u.replace(/\d+/g, "#")));
    for (const u of more) this.told.add(u.replace(/\d+/g, "#"));
    return [said && `${said}\nChange those that need it.`, ...more].filter(Boolean).map((s) => `\n\n[${s}]`).join("");
  }

  /** A background job ended. */
  job(id: string, exit: number | null | undefined, ms: number, output: string): string {
    const j = this.jobs.get(id);
    if (!j) return "";
    this.jobs.delete(id);
    return this.note(j.args, exit, ms, output, j.rev);
  }

  private edited(r: ToolResult, cut: boolean): string {
    const file = String(r.meta?.path ?? "").replaceAll("\\", "/");
    if (!r.ok || r.meta?.unchanged || !file) return "";
    this.edits++;
    if (!PROSE.test(file)) this.t.proofs.rev++;
    if (cut) return ""; // the rest of it is still to come
    const now = faults(file, this.t.read(file));
    return now.length ? `\nBut ${now.join(" ")}` : "";
  }

  private ran(args: Record<string, unknown>, r: ToolResult): string {
    const command = String(args.command);
    if (typeof r.meta?.exitCode !== "number" && !r.meta?.timedOut) return ""; // not run
    if (!command.split(/&&|\|\||[;|\n]/).every((c) => LOOKS.test(c.trim()))) this.ranAt = this.edits;
    let said = "";
    if (!this.sedded && /\bsed\s+(?:-\w+\s+)*-i|\bperl\s+-\w*i|\bSet-Content\b|(?:^|[;&|\n]\s*)(?:cat|echo|printf)\b[^|;&\n]*>{1,2}\s*["']?[\w./\\-]+\.(?:[cm]?[jt]sx?|py|css|html?|go|rs|java|cs|c|cpp|php|rb|vue|svelte)\b/.test(command)) {
      this.sedded = true;
      said = "\n\n[Change files with edit_file, not with a command: it checks the result, and the user can undo it.]";
    }
    return said + this.note(args, r.meta?.timedOut ? null : (r.meta!.exitCode as number), Number(r.meta?.ms ?? 0), r.output, this.t.proofs.rev, !!r.meta?.timedOut);
  }

  private note(args: Record<string, unknown>, exit: number | null | undefined, ms: number, output: string, rev: number, late = false): string {
    const c = checkIn(String(args.command)), ok = c && !late ? verdict(c.sure, exit, output) : null;
    if (!c || ok === null) return "";
    const old = this.t.proofs.all.get(c.name), worse = !ok && !!old?.ok && this.edits > 0;
    this.t.proofs.all.delete(c.name); // the last one stands last
    this.t.proofs.all.set(c.name, { name: c.name, ok, green: ok || !!old?.green, at: rev, args, ms, again: c.again && !args.background, said: end(output), now: true, had: ok ? this.files() : old?.had });
    const hidden = !ok && !c.sure && exit === 0 ? "\n\n[This failed. The exit code 0 is that of the last command in the line, not of the check.]" : "";
    return hidden + (worse ? `\n\n[This passed before your last changes, so they broke it.${this.since(old?.had)}]` : "");
  }
  private files = () => new Map(this.t.changes().map((c) => [c.path, c.now]));
  /** What was changed since a check passed. A model finds its mistake there quicker than in the whole output (26 of 30 tasks instead of 17 in Modulator's trial). */
  private since(had?: Map<string, string | null>): string {
    if (!had) return "";
    const flat = (t: string | null) => (t ?? "").replaceAll("\r\n", "\n"), parts = this.t.changes().flatMap((c) => {
      const was = had.has(c.path) ? had.get(c.path)! : c.before;
      return was === c.now ? [] : [c.now === null ? `${c.path} (deleted)` : `${c.path}:\n${lineDiff(flat(was), flat(c.now), 1)}`];
    });
    const all = parts.join("\n");
    return !parts.length ? "" : all.length > 2500 ? ` Changed since then: ${this.t.changes().filter((c) => (had.has(c.path) ? had.get(c.path) : c.before) !== c.now).map((c) => c.path).slice(0, 12).join(", ")}.` : ` Changed since then (- is gone, + is new):\n${all}`;
  }

  /** Something the user set is run after every edit. */
  checked(command: string, ok: boolean, output: string): void {
    const old = this.t.proofs.all.get(command);
    this.t.proofs.all.delete(command);
    this.t.proofs.all.set(command, { name: command, ok, green: ok || !!old?.green, at: this.t.proofs.rev, args: { command }, ms: 0, again: true, said: end(output), now: true, had: ok ? this.files() : old?.had });
    this.ranAt = this.edits;
  }

  /** This task changed something. */
  get begun(): boolean { return this.edits > 0; }
  /** Checks passed after the last change, and none failed. */
  get proven(): boolean { const ps = [...this.t.proofs.all.values()].filter((p) => p.at === this.t.proofs.rev && p.now); return ps.length > 0 && ps.every((p) => p.ok); }

  /** What has been checked, in words, for whoever looks at the work afterwards. */
  state(): string {
    const ps = [...this.t.proofs.all.values()].filter((p) => p.at === this.t.proofs.rev);
    return ps.length ? ps.map((p) => `\`${p.name}\` ${p.ok ? "passes" : "FAILS"}`).join(", ") : "Nothing has been run since the last change.";
  }

  /** Once per reason, and again only if something was changed meanwhile: a model that cannot do better has to get out. */
  private once(reason: string, most: number): boolean {
    const h = this.holds.get(reason), rev = this.edits;
    if (h && (h.n >= most || h.rev === rev)) return false;
    this.holds.set(reason, { n: (h?.n ?? 0) + 1, rev });
    return true;
  }

  /** The model says that it is done. null: it is. */
  async finish(): Promise<Hold | null> {
    this.open = [];
    const changes = this.t.changes(), { proofs, level } = this.t;
    if (!changes.length) return null;
    const code = changes.filter((c) => !PROSE.test(c.path));

    // 1. Files that cannot work as they are.
    const bad = code.flatMap((c) => (c.now === null || (c.before !== null && faults(c.path, c.before).length) ? [] : faults(c.path, c.now)));
    if (bad.length) {
      if (this.once("syntax", 3)) return { told: `You are not done:\n${list(bad)}\nFix ${bad.length > 1 ? "them" : "it"}, then finish.`, said: `Not done yet: ${bad.join(" ")}` };
      this.open.push(...bad);
    }

    // 2. Checks that ran before the last change are run again, without asking the model.
    const due = this.t.part ? [] : [...proofs.all.values()].reverse().filter((p) => p.at !== proofs.rev);
    let left = WAIT;
    for (const p of bad.length || !code.length ? [] : due.filter((p) => p.again && (p.now || p.green)).slice(0, 3)) {
      if ((left -= p.ms) < 0) break;
      const r = await this.t.run(p.args);
      if (typeof r.meta?.exitCode === "number") { this.ranAt = this.edits; this.note(p.args, r.meta.timedOut ? null : r.meta.exitCode, Number(r.meta.ms ?? p.ms), r.output, proofs.rev, !!r.meta.timedOut); }
    }
    const fails = this.t.part ? [] : [...proofs.all.values()].filter((p) => !p.ok && p.at === proofs.rev && (p.now || p.green));
    const fell = fails.filter((p) => p.green);
    if (fails.length) {
      const p = (fell.length ? fell : fails).at(-1)!, what = p.green ? this.since(p.had).trim() : "", text = `\`${p.name}\` ${p.green ? "passed before and fails now" : "fails"}`;
      if (this.once("checks", p.green ? 2 + level : 1 + level)) return {
        told: `You are not done: ${text}. Its output ends with:\n${p.said}\n${what ? `${what}\n` : ""}Find the cause, fix it in the code and run it again. Never change a test just to make it pass.${p.green ? "" : " If it failed before your work already and has nothing to do with the request, leave it and say so in your reply."} If you cannot fix it, say so plainly in your reply.`,
        said: `Not done yet: ${text}.`,
      };
      this.open.push(...fails.map((f) => `\`${f.name}\` fails.`));
    }

    // 3. What is missing, left over, or does not fit together.
    const gaps = leftovers(code), ends = this.t.part ? [] : await this.ends(code);
    if (gaps.length + ends.length) {
      if (this.once("gaps", level ? 2 : 1)) return { told: `You are not done:\n${list([...gaps, ...ends])}\nFix it, or if something is meant to be like that, say why in one sentence. Then finish.`, said: `Not done yet: ${[...gaps, ...ends].join(" ")}` };
      this.open.push(...gaps, ...ends);
    }

    // 4. Only some of the tests that use what was changed have run.
    const ran = [...proofs.all.values()].filter((p) => p.at === proofs.rev && p.now).map((p) => p.name);
    if (!this.t.part && !bad.length && ran.length && !this.holds.has("unrun")) {
      const rest = unrun(code.map((c) => c.path), ran, await this.t.files(), this.brisk());
      const whole = rest && rest.tests.length > 6 ? this.t.known?.() : "", how = whole || rest?.command;
      if (rest && this.once("unrun", 1)) return { told: `You are not done: these tests use what you changed, but have not run since: ${rest.tests.slice(0, 12).join(", ")}${rest.tests.length > 12 ? ` and ${rest.tests.length - 12} more` : ""}. Run them too${how ? `: \`${how}\`` : ""}. Read the output and fix what is wrong in the code.`, said: `Not done yet: ${rest.tests.length === 1 ? "a test that uses" : `${rest.tests.length} tests that use`} the change ${rest.tests.length === 1 ? "has" : "have"} not run.` };
    }

    // 5. Changed since anything was run. The engine cannot know how, so the model has to.
    if (!this.t.part && code.length && this.ranAt < this.edits) {
      const stale = [...proofs.all.values()].reverse().find((p) => p.at !== proofs.rev && (p.now || p.green)), known = stale?.name ?? (level ? this.t.known?.() : "");
      if (known && this.once("unchecked", 1)) return { told: `You changed files and have not checked them since. Run \`${known}\` now, read the real output and fix what is wrong. If that is not possible here, say why in your reply.`, said: `Not done yet: \`${known}\` has not run since the last change.` };
    }
    return null;
  }
  /** Nothing was run after the last edit, and nobody asked for it. */
  get untried(): boolean { return this.edits > 0 && this.ranAt < this.edits && !this.holds.has("unchecked"); }

  /** Parts of the project that do not fit each other, as far as the task brought that about. */
  private async ends(changes: Change[]): Promise<string[]> {
    const mine = changes.filter((c) => c.now !== null).map((c) => c.path), all = await this.t.files();
    if (all.filter((f) => /\.(?:html?|[cm]?[jt]sx?|css|svelte|vue)$/i.test(f)).length > 1500) return [];
    const texts = new Map<string, string>(), read = (f: string) => texts.get(f) ?? (texts.set(f, this.t.read(f)), texts.get(f)!);
    const now = looseEnds(mine, [...new Set([...all, ...mine])].filter((f) => this.t.exists(f)), read, (f) => this.t.exists(f));
    if (!now.length) return [];
    const old = new Map(changes.map((c) => [c.path, c.before])), was = (f: string) => (old.has(f) ? old.get(f) !== null : this.t.exists(f));
    const before = new Set(looseEnds([...old].flatMap(([f, t]) => (t === null ? [] : [f])), [...new Set([...all, ...old.keys()])].filter(was), (f) => old.get(f) ?? read(f), was));
    return now.filter((e) => !before.has(e)).slice(0, 8);
  }
}
