import { headTail } from "../util";

// Command output is prompt the model must process, so remove noise before it gets there.
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const NOISY = /\b(test|build|tsc|lint|check|install|pytest|jest|vitest|cargo|make|gradle|mvn|npm|pnpm|yarn|bun)\b/;
const VIEWING = /(?:^|[;&|]\s*)(?:cat|sed|head|tail|grep|rg|awk|diff|git\s+(?:diff|show|log))\b/;
const PASSED = /^\s*(?:✓|✔|\(pass\)|PASS\s|ok \d+\b|test .+ \.\.\. ok$)/;
const IMPORTANT = /error|fail|expect|assert|exception|panic|warn/i;

/** Steps of a stack trace through the test runner itself, and what TAP says besides the failure. */
const INSIDE = /^\s+(?:at )?.*(?:\(|\s)(?:node:(?:internal|async_hooks|events|timers|vm|module)\b|file:\/\/\S*\/node_modules\/|\S*[\\/]node_modules[\\/])\S*\)?$/, TAP = /^\s+(?:duration_ms|type|failureType|operator|code): /;
const FAILED = /^\s*(?:not ok \d+\b|\(fail\)|●\s|_{3,} .+ _{3,}$|✖ |✗ |× |\d+\) \S)/, DONE = /^(?:Test Suites:|={5,}|# tests |\s*\d+ (?:pass|fail|passing|failing)\b|---+$)/;
/** Of failures with the same cause, two are shown whole and the rest by name: otherwise the one that is different drowns, or is cut off. */
function sameCause(lines: string[]): string[] {
  const out: string[] = [], seen = new Map<string, number>(), after = lines.some((l) => l.startsWith("(fail) ")); // Bun writes the name below
  let block: string[] = [], name = "", more = 0;
  const flush = () => {
    const key = block.filter((l) => l !== name).join("\n").replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`[^`\n]*`/g, "…").replace(/\d+(?:\.\d+)?/g, "#").replace(/[ \t]+/g, " "), n = seen.get(key) ?? 0;
    if (name) seen.set(key, n + 1);
    if (name && n > 1 && block.length > 2) { out.push(name); more++; } else out.push(...block);
    block = []; name = "";
  };
  for (const l of lines) {
    if (after) { block.push(l); if (l.startsWith("(fail) ")) { name = l; flush(); } }
    else { if (FAILED.test(l) || DONE.test(l)) flush(); if (FAILED.test(l)) name = l; block.push(l); }
  }
  flush();
  return more ? [`[${more} of the failures have the same cause as one that is shown whole, so they are only named]`, ...out] : out;
}
/** Cuts out the middle, but names the tests that fail there. */
export function shorten(text: string, cap: number): string {
  const t = headTail(text, cap);
  if (!t.truncated) return text;
  const at = t.text.search(/\n\.\.\. \[\d+ chars omitted\] \.\.\.\n/), tail = t.text.slice(at).replace(/^\n[^\n]*\n/, ""), lost = text.slice(at, text.length - tail.length).split("\n").filter((l) => FAILED.test(l)).map((l) => l.trim().slice(0, 120));
  return at < 0 || !lost.length ? t.text : `${t.text.slice(0, at)}\n... [left out, with these failures in it: ${lost.slice(0, 15).join("; ")}${lost.length > 15 ? `; and ${lost.length - 15} more` : ""}] ...\n${tail}`;
}

export function condense(command: string, output: string): string {
  const text = output.replace(ANSI, "").replace(/\r\n/g, "\n").replace(/[^\n]*\r/g, "");
  // Never rewrite short output, or output the model is reading as file content.
  if (text.length < 1500 || !NOISY.test(command) || VIEWING.test(command.replace(/\|\s*(?:tail|head)\b[^;&|]*/g, ""))) return text; // `npm test | tail -40` is still a test
  const lines = text.split("\n"), kept: string[] = [];
  const tap = lines.some((l) => /^TAP version /.test(l)) || lines.filter((l) => /^\s*(?:not )?ok \d+ /.test(l)).length > 2;
  let passed = 0;
  const shape = (l: string) => l.replace(/\d+/g, "#");
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (PASSED.test(l)) {
      passed++;
      if (/^\s*ok \d/.test(l) && /^\s+---$/.test(lines[i + 1] ?? "")) while (i + 1 < lines.length && !/^\s+\.\.\.$/.test(lines[++i]!));
      continue;
    }
    if (INSIDE.test(l) || (tap && (TAP.test(l) || /^\s*# Subtest: /.test(l)))) continue;
    let j = i + 1;
    if (l.trim() && !IMPORTANT.test(l)) while (j < lines.length && shape(lines[j]!) === shape(l)) j++;
    if (j - i >= 5) { kept.push(l, `[${j - i - 2} similar lines]`, lines[j - 1]!); i = j - 1; }
    else kept.push(l);
  }
  const all = kept.join("\n").length > 4000 ? sameCause(kept) : kept;
  if (passed) all.unshift(`[${passed} passing-test lines omitted]`);
  return all.join("\n");
}
