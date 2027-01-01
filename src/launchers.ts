/**
 * The user's own llama.cpp start files (.bat, .cmd; .sh elsewhere). They run exactly as written. tokencode only reads
 * them to learn the address, the model and the key. Files that were found are listed; nothing runs before it is chosen.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface Launcher {
  name: string; file: string; /** as written, made absolute */ model?: string; label: string; alias?: string; port: number; apiKey?: string;
  /** Set when the file also opens another coding tool: just its llama-server line, in its folder, with its variables. */
  only?: { command: string[]; cwd: string; env: Record<string, string> };
  /** It opens another coding tool and its llama-server line cannot be read, so it cannot be run from here. */
  closed?: boolean;
  /** Keys for the menus it shows (`choice`): what they pick by themselves after a while. */
  keys?: string;
  /** Taken from a server that was running. */
  copied?: boolean;
}
const win = process.platform === "win32";
export const KINDS = win ? /\.(bat|cmd)$/i : /\.(bat|cmd|sh)$/i;
const SERVER = /llama-server|llama\.cpp[^\n]*server/i, TOOL = /^(opencode(-ai)?|aider|codex|claude|crush|qwen|cline)(\.(cmd|exe|ps1))?$/i;
const split = (s: string) => [...s.matchAll(/((?:"[^"]*"|'[^']*'|[^\s"'])+)/g)].map((m) => m[0].replace(/["']/g, ""));
const text = (file: string): string | null => { try { return fs.statSync(file).size > 64_000 ? null : fs.readFileSync(file, "utf8"); } catch { return null; } };

/**
 * Settings from a start file and the files it calls. Understands `set`, `%NAME%`, `%~dp0`, `cd`, `$NAME` and lines
 * continued with ^, \ or `. What it cannot work out is read from the running server later (`started`).
 */
export function readLauncher(file: string, read = text): Omit<Launcher, "name"> & { server: boolean } {
  const vars = new Map<string, string>(), own = new Map<string, string>();
  let command = "", cwd = "", server = false, tool = false, first = "", keys = "";
  const visit = (file: string, deep: number) => {
    const body = read(file);
    if (body === null) return;
    const dir = file.replace(/[\\/][^\\/]*$/, ""), sep = file.includes("\\") ? "\\" : "/", batch = /\.(bat|cmd)$/i.test(file);
    first ||= dir;
    cwd ||= dir; // as a double click does
    const full = (p: string) => (/^([a-z]:)?[\\/]/i.test(p) ? p : `${cwd.replace(/[\\/]$/, "")}${sep}${p.replace(/^\.[\\/]/, "")}`);
    const fill = (s: string) => {
      s = s.replace(/%~dp0/gi, () => dir + sep).replace(/\$PSScriptRoot/gi, () => dir);
      for (let i = 0; i < 5; i++) s = s.replace(batch ? /[%!]([\w.()-]+)[%!]/g : /\$\{?(\w+)\}?/g, (all, n) => vars.get(n.toLowerCase()) ?? (/^cd$/i.test(n) ? cwd : process.env[n]) ?? all);
      return s;
    };
    for (const line of body.replace(/^\uFEFF/, "").replace(batch ? /\^[ \t]*\r?\n/g : /[\\`][ \t]*\r?\n/g, " ").split(/\r?\n/)) {
      const l = line.trim().replace(/^@/, "");
      if (/^(rem\b|::|#|echo\b|title\b|if\s.*\becho\b)/i.test(l)) continue;
      const pick = batch && l.match(/^choice\b.*\s\/d[\s:]+"?(\w)/i);
      if (pick) { keys += `${pick[1]}\r\n`; continue; }
      if (!batch && /\bopencode(-ai)?\b(?![\w-]*\.(ps1|bat|json))/i.test(l)) tool = true; // a script finds programs in many ways
      const set = batch ? l.match(/^set\s+(?:\/a\s+)?"?([\w.()-]+)=(.*?)"?$/i) : l.match(/^(?:export\s+)?\$?([\w:]+)\s*=\s*["']?(.*?)["']?$/);
      if (set) {
        const value = fill(set[2]!), name = set[1]!.replace(/^env:/i, "");
        vars.set(name.toLowerCase(), value);
        own.set(name, value);
        server ||= SERVER.test(value);
        continue;
      }
      const go = l.match(/^(?:cd|pushd|set-location)\s+(?:\/d\s+)?"?(.*?)"?$/i);
      if (go) { cwd = full(fill(go[1]!)).replace(/(?<=[^:\\/])[\\/]+$/, ""); continue; }
      const words = split(fill(l)), at = words.findIndex((w) => SERVER.test(w.split(/[\\/]/).pop()!));
      if (at >= 0) { server = true; if (!command || words.length > at + 1) command = JSON.stringify(words.slice(at)); continue; }
      tool ||= words.some((w, i) => TOOL.test(w.split(/[\\/]/).pop()!) && words.slice(0, i).every((x) => /^(call|start|npx|cmd(\.exe)?|&|\/\w+|-y|)$/i.test(x) || i < 3 && /^start$/i.test(words[0]!)));
      const next = words.find((w) => /\.(bat|cmd|ps1|sh)$/i.test(w));
      if (next && deep < 5) visit(full(next), deep + 1);
    }
  };
  visit(file, 0);
  const words: string[] = command ? JSON.parse(command) : [];
  const arg = (...names: string[]) => {
    for (let i = words.length - 1; i > 0; i--) {
      if (names.includes(words[i]!)) return words[i + 1];
      const n = names.find((n) => words[i]!.startsWith(`${n}=`));
      if (n) return words[i]!.slice(n.length + 1);
    }
  };
  const known = (s?: string) => (s && !/%\w+%|!\w+!|\$\w/.test(s) ? s : undefined);
  const given = known(arg("-m", "--model")), sep = file.includes("\\") ? "\\" : "/";
  const model = given && (/^([a-z]:)?[\\/]/i.test(given) ? given : `${cwd.replace(/[\\/]$/, "")}${sep}${given.replace(/^\.[\\/]/, "")}`);
  const port = Number(known(arg("--port")) ?? vars.get("llama_arg_port")), alias = known(arg("-a", "--alias"))?.split(",")[0];
  const label = (given ?? known(arg("-hf", "-hfr", "--hf-repo")) ?? "").split(/[\\/]/).pop()!.replace(/(-00001-of-\d{5})?\.gguf$/i, "") || alias || file.split(/[\\/]/).pop()!.replace(/\.\w+$/, "");
  const whole = words.length > 1 && given && words.every((w) => known(w) !== undefined || w === "") && !words.some((w) => /^(&+|\|+|[12]?>.*|@\w+)$/.test(w));
  return { file, model, label, alias, port: port > 0 && port < 65536 ? port : 8080, apiKey: known(arg("--api-key")), server, ...(keys ? { keys } : {}), ...(tool && !whole ? { closed: true } : {}), ...(tool && whole ? { only: { command: words, cwd, env: Object.fromEntries(own) } } : {}) };
}

export interface Server { pid: number; port: number; command: string[] }
/** A Windows command line in parts. */
export const parts = (line: string) => [...line.matchAll(/(?:[^\s"]|"(?:\\"|[^"])*"?)+/g)].map((m) => m[0].replace(/\\"|"/g, (q) => (q === '"' ? "" : '"')));
/** llama.cpp servers that run now, whoever started them. */
export function running(): Server[] {
  const out = win
    ? spawnSync("powershell.exe", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter \"Name like 'llama-server%' or (CommandLine like '%.gguf%' and CommandLine like '%--port%')\" | Sort-Object CreationDate | ForEach-Object { \"$($_.ProcessId)`t$($_.ExecutablePath)`t$($_.CommandLine)\" }"], { encoding: "utf8", windowsHide: true }).stdout
    : spawnSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" }).stdout.split("\n").filter((l) => /^\s*\d+\s+(\S*\/)?(\w+\s+\S*\/)?llama-server/.test(l)).map((l) => l.trim().replace(/^(\d+)\s+/, "$1\t\t")).join("\n");
  return (out ?? "").split(/\r?\n/).flatMap((l) => {
    const [pid, exe, line] = l.split("\t");
    if (!Number(pid) || !line || /^(powershell|cmd|conhost|pwsh)(\.exe)?$/i.test((exe ?? "").split("\\").pop()!)) return [];
    const command = parts(line), at = command.findIndex((w) => /^--port(=|$)/.test(w));
    if (exe) command[0] = exe;
    return [{ pid: Number(pid), port: Number((at < 0 ? "" : command[at]!.split("=")[1] ?? command[at + 1]) || 8080), command }];
  });
}
/** Process number and port of each. */
export const servers = () => new Map(running().map((s) => [s.pid, s.port]));

// ---- what the user added or chose
interface Saved { files: string[]; /** model file → start file to use for it */ uses: Record<string, string>; /** the port a start file really used */ ports: Record<string, number> }
const store = () => path.join(process.env.TOKENCODE_HOME ?? path.join(os.homedir(), ".tokencode"), "launchers.json");
function saved(): Saved {
  try { const s = JSON.parse(fs.readFileSync(store(), "utf8")); return { files: s.files ?? [], uses: s.uses ?? {}, ports: s.ports ?? {} }; } catch { return { files: [], uses: {}, ports: {} }; }
}
function keep(s: Saved) { fs.mkdirSync(path.dirname(store()), { recursive: true }); fs.writeFileSync(store(), JSON.stringify(s, null, 2)); scan = null; }

const same = (a: string, b: string) => { const n = (p: string) => { try { p = fs.realpathSync(p); } catch { /* as written */ } return win ? p.toLowerCase().replaceAll("/", "\\") : p; }; return n(a) === n(b); };
/** The start file that loading this model should run, once the user has used one for it. */
export function launcherFor(model: string): string | null {
  const file = Object.entries(saved().uses).find(([m]) => same(m, model))?.[1];
  return file && fs.existsSync(file) ? file : null;
}
export function useFor(model: string, file: string | null) {
  const s = saved();
  for (const m of Object.keys(s.uses)) if (same(m, model)) delete s.uses[m];
  if (file) s.uses[model] = file;
  keep(s);
}
export function usedPort(file: string, port: number) { const s = saved(); s.ports[file] = port; keep(s); }
export function addLauncher(file: string): Launcher {
  file = path.resolve(file.replace(/^"|"$/g, ""));
  if (!KINDS.test(file)) throw new Error("Choose a .bat or .cmd file that starts llama-server.");
  if (!fs.existsSync(file)) throw new Error(`There is no file ${file}`);
  const s = saved();
  if (!s.files.some((f) => same(f, file))) keep({ ...s, files: [...s.files, file] });
  return launchers().find((l) => same(l.file, file))!;
}

const copies = () => path.join(path.dirname(store()), "launchers");
/** Keeps the exact command of a server that runs, so that tokencode can start it without the scripts around it. */
export function copyRunning(except?: number): Launcher {
  // A server with presets starts another one for each model: that one has the real settings.
  const all = running().filter((s) => s.port !== except && s.command.length > 1), s = all.filter((s) => s.command.some((w) => w === "-m" || w === "--model")).pop() ?? all.pop();
  if (!s) throw new Error("No llama.cpp server of yours is running. Start your own launcher, wait until the model has loaded, then press this again.");
  const m = ["-m", "--model"].map((n) => s.command.indexOf(n)).find((i) => i > 0), model = m === undefined ? undefined : s.command[m + 1];
  const label = (model ?? "model").split(/[\\/]/).pop()!.replace(/(-00001-of-\d{5})?\.gguf$/i, "");
  const file = path.join(copies(), `${label.replace(/[^\w .()-]/g, "_")}.json`);
  fs.mkdirSync(copies(), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ command: s.command, cwd: path.dirname(s.command[0]!), port: s.port }, null, 2), { mode: 0o600 });
  scan = null;
  return launchers().find((l) => l.file === file)!;
}
function readCopy(file: string): Launcher {
  const c = JSON.parse(fs.readFileSync(file, "utf8")), cmd: string[] = c.command, arg = (...n: string[]) => { const i = cmd.findIndex((w) => n.includes(w)); return i > 0 ? cmd[i + 1] : undefined; };
  const label = path.basename(file, ".json"), model = arg("-m", "--model");
  return { name: `${label} (your settings)`, file, label, model: model && path.resolve(c.cwd, model), alias: arg("-a", "--alias")?.split(",")[0], port: c.port, apiKey: arg("--api-key"), only: { command: cmd, cwd: c.cwd, env: {} }, copied: true };
}

let scan: { at: number; key: string; list: Launcher[] } | null = null;
/** Added ones first, then those found next to models and llama.cpp, on the desktop and in Documents and Downloads. */
export function launchers(near: string[] = []): Launcher[] {
  const key = near.join("\n");
  if (scan && Date.now() - scan.at < 10_000 && (scan.key === key || !near.length)) return scan.list;
  const list: Launcher[] = [], home = os.homedir(), { files: added, ports } = saved();
  const add = (file: string, sure: boolean) => {
    try {
      if (!KINDS.test(file) || list.some((l) => same(l.file, file)) || !fs.statSync(file).isFile()) return;
      const { server, ...l } = readLauncher(file);
      if (!server && !sure) return;
      const base = path.basename(file);
      let name = base;
      for (let i = 2; list.some((l) => l.name === name); i++) name = `${base} (${i})`;
      list.push({ name, ...l, port: ports[file] ?? l.port });
    } catch { /* unreadable */ }
  };
  const look = (dir: string, depth: number) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries.slice(0, 1000)) {
      if (e.isFile()) add(path.join(dir, e.name), false);
      else if (depth > 0 && e.isDirectory() && !/^(\.|node_modules|AppData)/i.test(e.name)) look(path.join(dir, e.name), depth - 1);
    }
  };
  try { for (const f of fs.readdirSync(copies())) if (f.endsWith(".json")) try { list.push(readCopy(path.join(copies(), f))); } catch { /* damaged */ } } catch { /* none */ }
  for (const f of added) add(f, true);
  const usual = ["Desktop", "OneDrive/Desktop", "Documents", "Downloads", "llama.cpp", "models"].map((d) => path.join(home, d));
  for (const d of new Set([...near, home, ...(win ? ["C:\\llama.cpp", "C:\\llama", "C:\\models"] : [])])) look(d, 0);
  for (const d of usual) look(d, 1);
  scan = { at: Date.now(), key, list };
  return list;
}

export function pickLauncher(): string {
  const script = "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.OpenFileDialog; $d.Title = 'Choose the file that starts llama-server'; $d.Filter = 'Start files|*.bat;*.cmd'; if ($d.ShowDialog((New-Object System.Windows.Forms.Form -Property @{TopMost = $true})) -eq 'OK') { [Console]::OutputEncoding = [Text.Encoding]::UTF8; Write-Output $d.FileName }";
  return win ? spawnSync("powershell.exe", ["-NoProfile", "-STA", "-Command", script], { encoding: "utf8", windowsHide: true }).stdout?.trim() ?? "" : "";
}

/** How to run it: in its own folder, as a double click would. */
export function runLauncher(l: Launcher): string | string[] {
  if (!l.only) return win ? `"${l.file}"` : ["/bin/sh", l.file];
  const [exe, ...rest] = l.only.command, beside = path.resolve(l.only.cwd, exe!);
  return [[beside, `${beside}.exe`].find((f) => fs.existsSync(f)) ?? exe!, ...rest];
}
