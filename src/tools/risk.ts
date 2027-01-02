/**
 * Which commands the user is asked about first: those that could destroy something or reach outside the project. Everything
 * else runs. This goes by patterns and is a safety net, NOT a sandbox. Words in a commit message or in code that is written
 * to a file do not count, as they do nothing there.
 */
const START = String.raw`(?:^|[;&|(\n` + "`" + String.raw`]\s*|\b(?:time|nohup|exec|env|xargs)\s+(?:-\S+\s+|\w+=\S*\s+)*)`;
const GIT = String.raw`\bgit(?:\.exe)?\s+(?:-[cC]\s+\S+\s+|--?[\w-]+(?:=\S+)?\s+)*`;
/** The rest of the same command. */
const MORE = String.raw`[^;&|\n]*`;
const OUTSIDE = String.raw`(?:~|\$HOME\b|%USERPROFILE%|\$env:|[A-Za-z]:[\\/]|\.\.(?:[\\/]|\s|["']|$)|\/(?!tmp\/|dev\/null))`;
const rule = (pattern: string, flags = "") => new RegExp(pattern, flags);

const RULES: [RegExp, string][] = [
  [/\brm\s+(?:\S+\s+)*?(?:-[a-zA-Z]*[rRf]|--recursive|--force)/, "recursive or forced delete"],
  [/\bfind\b.*(?:\s-delete\b|-exec(?:dir)?\s+rm\b)/, "bulk delete"],
  [rule(`${GIT}(?:reset\\s${MORE}--hard|push\\b(?!${MORE}\\s(?:--dry-run|-n)\\b)|clean\\b(?!${MORE}\\s(?:--dry-run|-\\w*n))|branch\\s${MORE}-D|stash\\s+(?:drop|clear)|rebase\\b|filter-branch)`), "git history or remote change"],
  [rule(`${GIT}(?:checkout\\s+(?:--\\s|\\.|-f|[^-\\s]\\S*\\.[a-z]{1,5}\\b)|restore\\b(?!${MORE}--staged)|switch\\s+(?:-f|--discard))`), "discards uncommitted changes"],
  [rule(`${START}(?:sudo|su|doas|runas)\\b`), "privilege escalation"],
  [/(?<![\w.\/\\-])(?:mkfs\S*|shred|shutdown|reboot|halt|poweroff|truncate)(?![\w.\/\\-])|\bdd\b.*\bof=/, "destructive system command"],
  [/\|\s*(?:[\w./]*\/)?(?:ba|z|da)?sh\b(?!\.)|\b(?:iex|Invoke-Expression)\b/i, "runs a script that is not in a file"],
  [/\b(?:chmod|chown)\s+(?:\S+\s+)*?-[a-zA-Z]*R/, "recursive permission change"],
  [rule(`${START}(?:pkill|killall|kill\\b(?!(?:\\s+-\\w+)*\\s+["']?(?:\\$!|%\\d+)["']?\\s*(?:$|[;&|\\n)])))\\b`), "kills processes"],
  [/\b(?:npm|bun|yarn|pnpm|cargo)\s+publish\b(?![^;&|\n]*--dry-run)/, "publishes a package"],
  [rule(`${START}(?:del|erase|rd|rmdir)\\b[^&|\\n]*\\s\\/[sq]\\b`, "i"), "recursive or forced delete"],
  [/\bRemove-Item\b[^;|\n]*-(?:r|fo)/i, "recursive or forced delete"],
  [rule(`${START}(?:format|diskpart|reg\\s+delete|taskkill|Stop-Process)\\b`, "i"), "destructive Windows command"],
  [rule(`(?:>{1,2}|\\btee\\s+(?:-a\\s+)?)\\s*["']?${OUTSIDE}`), "writes outside the project"],
  [rule(`${START}(?:rm|mv|cp|ln|del|move|copy)\\s+(?:${MORE}[\\s"'])?${OUTSIDE}`), "touches files outside the project"],
];

/** Folders that tools fill again by themselves. */
const MADE = String.raw`["']?(?!\S*\.\.)(?:\.[\\/])?(?:[\w.-]+[\\/])*(?:node_modules|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.next|\.nuxt|\.turbo|\.parcel-cache)(?:[\\/][\w.@-]+)*[\\/]?["']?`;
const REMADE = rule(String.raw`\b(?:rm|rmdir|rd|Remove-Item)(?:\s+(?:-{1,2}[\w-]+|\/[sq]))*(?:\s+${MADE})+(?:\s+(?:-{1,2}[\w-]+|\/[sq]))*\s*(?=$|[;&|\n)])`, "gi");
/** Files with a full name, in the project or /tmp. Forcing that deletes no more than a plain rm, which runs without a question. */
const FILE = String.raw`["']?(?:\.[\\/]|\/tmp\/)?(?:\w[\w-]*[\\/])*\w[\w.-]*\.\w{1,8}["']?`;
const NAMED = rule(String.raw`(^|[;&|(\n])\s*(?:rm\s+-f(?:\s+${FILE})+|(?:del|erase)(?:\s+\/[fq])+(?:\s+${FILE})+|Remove-Item(?:\s+-(?:Force|(?:Literal)?Path|ErrorAction\s+\w+))*\s+${FILE}(?:\s+-(?:Force|ErrorAction\s+\w+))*)\s*(?=$|[;&|\n)])`, "gi");
/** These read or print. Whatever text they are given does nothing. */
const PRINTS = /^\s*(?:echo|printf|grep|rg|findstr|Select-String|ls|dir|cat|type|head|tail|wc|git\s+(?:log|diff|show|status|grep|blame|commit|add))\b/i;
/** With one of these in the command, printed text can become a command. */
const RUNS = /(?<![\w.-])(?:[\w.:-]*[\\/])*(?:(?:ba|z|da|fi)?sh|xargs|eval|source|cmd|pwsh|powershell)(?:\.exe)?(?![\w.-])|\|\s*(?:node|bun|python3?|perl|ruby|php)\b/i;
const QUOTED = /"(?:\\[\s\S]|[^"\\])*"|'[^']*'/g, CALLS = /\$\(|`|<\(/;

/** In quotes, > writes nothing: sed -n '/<script>/,/<\/script>/p' */
const arrows = (q: string) => (q[0] === "'" || !CALLS.test(q) ? q.replaceAll(">", " ") : q);

/** The command without the parts that cannot do harm. */
function bare(command: string, root?: string): string {
  let c = command.replace(/(?:\d?>&\d|(?:\d|&)?>{1,2}\s*(?:\/dev\/null|nul)\b)/gi, " ");
  if (root) {
    const drive = root.match(/^([A-Za-z]):[\\/](.*)$/), slashed = root.replace(/\\/g, "/");
    for (const form of new Set([root, slashed, ...(drive ? [`/${drive[1]!.toLowerCase()}/${drive[2]!.replace(/\\/g, "/")}`] : [])])) {
      if (form.length > 3) c = c.replace(rule(form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + String.raw`(?![\w.-])(?![^\s"';&|]*\.\.)`, drive ? "gi" : "g"), ".");
    }
  }
  c = c.replace(REMADE, "ok").replace(NAMED, "$1 ok ");
  for (const [, name] of c.matchAll(/\b(\w+)=\$!/g)) c = c.replace(rule(`\\$\\{?${name}\\b\\}?`, "g"), "$$!"); // a program that it started itself
  if (RUNS.test(c)) return c;
  // cat > file <<'END' … END: the text only ends up in a file
  c = c.replace(/^([^\n]*\b(?:cat|tee)\b[^\n]*?)<<-?\s*(['"]?)(\w+)\2([^\n]*)\n([\s\S]*?)\n[ \t]*\3[ \t]*(?=\n|$)/gm, (all, before, quote, _end, after, text) => (!quote && CALLS.test(text) ? all : before + after));
  const parts = c.match(/(?:"(?:\\[\s\S]|[^"\\])*"|'[^']*'|\\[\s\S]|[^;&|\n"'\\])+|[;&|\n]+/g) ?? [];
  if (parts.join("") !== c) return c; // quotes that do not close
  return parts.map((p) => (PRINTS.test(p) && !CALLS.test(p.replace(/'[^']*'/g, "")) && !/>|--pre\b|--output\b/.test(p.replace(QUOTED, "")) ? " ok " : p.replace(QUOTED, arrows))).join("");
}

/** Why the user should be asked first, or null. `root` is the project's folder: full paths into it are fine. */
export const riskOf = (command: string, root?: string): string | null => { const c = bare(command, root); return RULES.find(([re]) => re.test(c))?.[1] ?? null; };
