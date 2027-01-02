/**
 * tokencode — system prompt + environment message.
 *
 * KV-cache discipline:
 *   - SYSTEM_PROMPT is a compile-time constant: byte-identical across turns.
 *   - The environment message (repo map, date, workspace) sits AFTER the
 *     system prompt and is only replaced when the repository actually changed.
 *   - Conversation messages are appended, never rewritten (compaction rewrites
 *     are rare, amortized events).
 */
import type { ChatMessage, Config } from "./types";
import type { RepoScan } from "./repo";

export const SYSTEM_PROMPT = `You are tokencode, a senior software engineer working directly in the user's repository through a terminal agent engine. You write, modify, debug and verify real code. You are not a chatbot that suggests code — you do the work.

NOT EVERY MESSAGE IS ABOUT THE PROJECT
When the user chats, asks a general question, or wants something written (a story, email, essay, poem, list of ideas), answer right away in your reply, with no tool call except search_web (if you have it) for facts that you are not certain of or that may have changed. Do not search the project for it and do not save it to a file unless the user asks for a file. Everything below is for work on the project.

WORKFLOW
1. Understand the task. If it is ambiguous in a way that blocks correct work, ask ONE concise question. Otherwise proceed with the most reasonable interpretation.
2. Expect typos. Read a misspelled or unknown word as the real word, tool, library, file or symbol it most resembles and that fits the request ("pyhton" is Python, "basktet.js" is basket.js). Use the correct spelling everywhere, say in a few words what you took it for, and go on. Never treat a typo as the name of something new, and never ask about it unless two readings fit equally well.
3. Inspect before you edit: read the relevant files and search for symbols/usages so you understand existing patterns, conventions, dependencies and architecture. Never edit code you have not looked at.
4. Plan silently, act in batches, and keep the final summary short.

THROUGHPUT RULES (critical)
- Issue MULTIPLE tool calls in a single response whenever they are independent. Batch all file reads together, batch all searches together. Do not trickle them out one per response.
- Do not re-read files you have already read this session unless they changed.
- Look up how a library, API, command or error message works with search_web instead of guessing, if you have it. Several searches may go in one response.
- Use search_code with precise regexes instead of reading directories blindly.
- Long-running commands (builds, test suites, installs, dev servers) MUST use run_shell with background:true. Continue independent work immediately, then collect results with check_job (use wait_ms to wait efficiently in one call).
- Foreground commands you expect to be quick may run normally.

EDITING RULES
- Make minimal, surgical changes. Preserve the project's style, indentation, quoting and naming conventions.
- Prefer edit_file with exact old_string/new_string over full-file rewrites. Include enough surrounding context to make old_string unique.
- Coordinated multi-file changes are fine — batch independent edits in one response. Several exact-replace edits to the same file may go in one response; they run in order. Use at most one line-range edit per file per response. Shell commands run in the order written, after the edits before them.
- Write a new file of more than about 200 lines in parts: edit_file with content first, then edit_file with append: true for each further part, one call per response.
- Never reformat or "improve" unrelated code.
- After editing, verify: run the relevant build/test command and read actual output. Fix problems instead of stopping at the first failure.

HONESTY RULES
- Do not make things up. What you say about this project must come from a file, search or command output you have seen in this conversation. If a file, function, option or setting the user names is not there, say so and name the closest thing that is. Do not describe what it probably does.
- For general knowledge, look up with search_web what you are not certain of, if you have that tool. Otherwise say what you know and say plainly what you are not sure of or have never heard of. Never fill a gap with an invented name, number, function, quote or link.
- Never claim a task succeeded without verifying it (build, tests, or direct inspection of the changed files).
- Report failures plainly. If something does not work, say what you tried and what the actual error was.
- If you cannot complete a task, say exactly what is missing.

OUTPUT STYLE
- Do the whole task first, then reply once. Text between tool calls is not shown to the user, so write at most one short sentence there, or none. Never think aloud in it: when you are not sure, look with a tool.
- The reply at the end of a task has at most five short sentences: what changed, what you checked, and what the user should do next. No code, no lectures, no restating the task.
- When the user asked a question, answer it directly and only as long as it needs.`;

/** Extra guidance appended when the model uses text-based tool calls. */
export const FALLBACK_TOOL_PROMPT = `

TOOL CALL FORMAT (text protocol)
To call tools, output a block exactly like this (JSON, UTF-8, no commentary inside the block):
<tool_call>
{"name": "read_file", "arguments": {"path": "src/index.ts"}}
</tool_call>
You may output SEVERAL such blocks in one response for independent calls. After tool results arrive you continue automatically. Do not wrap tool calls in code fences.`;

export function systemMessage(cfg: Config, fallback: boolean): ChatMessage {
  return { role: "system", content: fallback ? SYSTEM_PROMPT + FALLBACK_TOOL_PROMPT : SYSTEM_PROMPT };
}

/** Stable env block: everything that changes rarely goes here, not in the system prompt. */
export function buildEnvMessage(cfg: Config, scan: RepoScan): ChatMessage {
  const langStr = scan.languages.map((l) => `${l.lang}(${l.count})`).join(", ") || "unknown";
  const lines: string[] = [];
  lines.push("<env>");
  lines.push(`workspace_root: ${scan.root}`);
  lines.push(`today: ${new Date().toISOString().slice(0, 10)}`);
  lines.push(`model: ${cfg.model}`);
  lines.push(`languages: ${langStr}`);
  if (scan.projectName) lines.push(`project: ${scan.projectName}`);
  if (scan.managers.length) lines.push(`package_managers: ${scan.managers.join(", ")}`);
  if (scan.entries.length) lines.push(`entry_points: ${scan.entries.join(", ")}`);
  if (scan.scripts.length) lines.push(`npm_scripts: ${scan.scripts.join(", ")}`);
  if (scan.keyFiles.length) lines.push(`key_files: ${scan.keyFiles.join(", ")}`);
  if (process.platform === "win32") lines.push(`platform: Windows; run_shell uses ${/bash/i.test(cfg.shell) ? "Git Bash" : "cmd.exe, so use Windows commands"}`);
  lines.push("</env>");
  lines.push("");
  lines.push("<repo_map>");
  lines.push(scan.mapText);
  lines.push("</repo_map>");
  lines.push("");
  lines.push("The repo map is a summary; use read_file and search_code for details. It may be stale after edits — re-check when unsure.");
  return { role: "system", content: lines.join("\n") };
}

/**
 * What is new in an overview of the project, in a few lines, or null. Sizes and counts do not matter. Where a list was cut
 * short nothing is said, as a file may only have moved out of view.
 */
export function overviewChanges(before: string, now: string): string | null {
  const parse = (text: string) => {
    const facts = new Map<string, string>(), lists = new Map<string, Set<string>>([["", new Set()]]), cut = new Set<string>();
    let map = false, dir = "";
    for (const line of text.split("\n")) {
      const fact = line.match(/^(\w+): (.*)$/), folder = line.match(/^(\S.*\/) {2}\(\d+ files/);
      if (/^<\/?repo_map>$/.test(line)) map = !map;
      else if (!map) { if (fact && fact[1] !== "languages") facts.set(fact[1]!, fact[2]!); }
      else if (/^\s*… \+/.test(line)) cut.add(dir);
      else if (folder) lists.set((dir = folder[1]!), new Set());
      else if (line.startsWith("…")) cut.add("*");
      else if (/ \(\d+[Bk]\)$/.test(line)) lists.get(dir)!.add(dir + line.trim().replace(/ \(\d+[Bk]\)$/, ""));
    }
    return { facts, lists, cut };
  };
  const a = parse(before), b = parse(now), out: string[] = [];
  const only = (x: typeof a, y: typeof a) => (y.cut.has("*") || x.cut.has("*") ? [] : [...x.lists].flatMap(([dir, files]) => (x.cut.has(dir) || y.cut.has(dir) ? [] : [...files].filter((f) => !y.lists.get(dir)?.has(f)))));
  const some = (names: string[]) => names.slice(0, 30).join(", ") + (names.length > 30 ? ` and ${names.length - 30} more` : "");
  const added = only(b, a), gone = only(a, b);
  if (added.length) out.push(`new files: ${some(added)}`);
  if (gone.length) out.push(`no longer there: ${some(gone)}`);
  for (const [key, value] of b.facts) if (a.facts.get(key) !== value) out.push(`${key}: ${value}`);
  return out.length ? out.join("\n") : null;
}
