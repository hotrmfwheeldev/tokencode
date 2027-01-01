/**
 * Frees memory for models by closing other programs, on Windows. Only two kinds are ever offered: known launchers
 * and helpers that hold no work, and programs with a window. Services, drivers, security tools and everything in the
 * Windows folder never show up. A program that could hold unsaved work is only asked to close, so it can object.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inWindow } from "./app";
import { run } from "./hardware";

export interface Proc { id: number; name: string; bytes: number; path: string; title: string }
export interface App { name: string; label: string; bytes: number; /** a launcher or helper without work to lose */ safe: boolean; ids: number[] }
export interface Choice { auto: boolean; names: string[] }

const LAUNCHERS: Record<string, string> = {
  steam: "Steam", steamwebhelper: "Steam", epicgameslauncher: "Epic Games", epicwebhelper: "Epic Games", eadesktop: "EA app", origin: "Origin",
  upc: "Ubisoft Connect", ubisoftconnect: "Ubisoft Connect", galaxyclient: "GOG Galaxy", "galaxyclient helper": "GOG Galaxy", "battle.net": "Battle.net",
  riotclientservices: "Riot Client", riotclientux: "Riot Client", xboxpcapp: "Xbox", xboxpcappft: "Xbox", gamebar: "Xbox Game Bar", gamebarftserver: "Xbox Game Bar",
};
const HELPERS: Record<string, string> = {
  widgets: "Windows widgets", phoneexperiencehost: "Phone Link", yourphone: "Phone Link", wallpaper32: "Wallpaper Engine", wallpaper64: "Wallpaper Engine",
  ccxprocess: "Adobe Creative Cloud helper", adobenotificationclient: "Adobe notifications", jusched: "Java updater", ituneshelper: "iTunes helper", skype: "Skype",
};
/** Unless tokencode has its own window, its page is open in one of these. */
const BROWSER = /^(chrome|msedge|firefox|brave|opera|opera_gx|vivaldi|arc|zen|librewolf|waterfox|thorium|chromium|iexplore)$/;
const NAMES: Record<string, string> = { chrome: "Chrome", msedge: "Edge", firefox: "Firefox", brave: "Brave", opera: "Opera", opera_gx: "Opera GX", vivaldi: "Vivaldi" };
/** tokencode itself, model servers, and the window it may have been started from. */
const OURS = /^(tokencode|tokencode-window|msedgewebview2|forge|llama-server|basalt|strata|bun|node|windowsterminal|openconsole|conhost|cmd|powershell|pwsh|wezterm-gui|alacritty|mintty|explorer)$/;
const GAME = /\\(steamapps\\common|epic games|ea games|riot games|xboxgames)\\/i;

/** Everything here is from one user's session: see `SCAN`. */
export function pick(list: Proc[], windows = process.env.SystemRoot ?? "C:\\Windows", closable = inWindow): { apps: App[]; browser: number; game: boolean } {
  const low = (s: string) => s.toLowerCase(), known = (p: Proc) => LAUNCHERS[low(p.name)] ?? HELPERS[low(p.name)];
  const game = list.some((p) => GAME.test(p.path) && !known(p) && !/wallpaper_engine/i.test(p.path));
  const apps = new Map<string, App>();
  let browser = 0;
  for (const p of list) {
    const name = low(p.name);
    if (!closable && BROWSER.test(name)) { browser += p.bytes; continue; }
    if (!p.path || low(p.path).startsWith(`${low(windows)}\\`) || OURS.test(name) || p.id === process.pid) continue;
    const safe = known(p);
    if (safe && game && LAUNCHERS[name]) continue; // closing its launcher can close the game
    if (!safe && !list.some((x) => low(x.name) === name && x.title)) continue;
    const label = safe ?? (BROWSER.test(name) ? `${NAMES[name] ?? p.name}, with all its tabs` : p.name), key = safe ? label : name, a = apps.get(key) ?? { name: key, label, bytes: 0, safe: !!safe, ids: [] };
    a.bytes += p.bytes;
    a.ids.push(p.id);
    apps.set(key, a);
  }
  return { apps: [...apps.values()].sort((a, b) => Number(b.safe) - Number(a.safe) || b.bytes - a.bytes), browser, game };
}

const ps = (script: string) => run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `[Console]::OutputEncoding = [Text.Encoding]::UTF8; ${script}`], 30_000);
const SCAN = `$s = (Get-Process -Id $PID).SessionId; ConvertTo-Json -Compress @(Get-Process | Where-Object { $_.SessionId -eq $s } | ForEach-Object { [pscustomobject]@{ id = $_.Id; name = $_.ProcessName; bytes = $_.WorkingSet64; path = [string]$_.Path; title = [string]$_.MainWindowTitle } })`;
export const available = process.platform === "win32";
export async function scan(): Promise<ReturnType<typeof pick>> {
  const r = await ps(SCAN);
  try { return pick(JSON.parse(r.out)); } catch { throw new Error("Windows did not list the running programs."); }
}

const file = () => path.join(process.env.TOKENCODE_HOME ?? path.join(os.homedir(), ".tokencode"), "close-apps.json");
export function choice(): Choice {
  try {
    const c = JSON.parse(fs.readFileSync(file(), "utf8"));
    return { auto: c.auto === true, names: Array.isArray(c.names) ? c.names.filter((n: unknown) => typeof n === "string") : [] };
  } catch { return { auto: false, names: [] }; }
}
export function choose(c: Choice): void {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(c));
}

/** Ask each program to close. Only launchers and helpers are ended when they stay. Returns a line for the chat, or "". */
export async function close(names: string[]): Promise<string> {
  const apps = (await scan()).apps.filter((a) => names.includes(a.name));
  if (!apps.length) return "";
  const before = os.freemem(), ids = (list: App[]) => list.flatMap((a) => a.ids).join(","), safe = apps.filter((a) => a.safe);
  await ps(`Get-Process -Id ${ids(apps)} -ErrorAction SilentlyContinue | ForEach-Object { [void]$_.CloseMainWindow() }; Start-Sleep 3`);
  if (safe.length) {
    const left = (await scan()).apps.filter((a) => a.safe && names.includes(a.name)); // looked up again: numbers get reused
    if (left.length) await ps(`Stop-Process -Force -ErrorAction SilentlyContinue -Id ${ids(left)}; Start-Sleep 1`);
  }
  const still = new Set((await scan()).apps.map((a) => a.name)), freed = Math.max(0, os.freemem() - before) / 1024 ** 3;
  const label = (on: boolean) => apps.filter((a) => still.has(a.name) === on).map((a) => a.label).join(", ");
  return [label(false) && `Closed ${label(false)}${freed >= 0.1 ? `, which freed ${freed.toFixed(1)} GB of memory` : ""}.`, label(true) && `Still open: ${label(true)}. It may be asking you to save, or keeps running beside the clock.`].filter(Boolean).join(" ");
}
/** Before a model loads, if the user turned that on. Never stands in the way of loading. */
export async function auto(): Promise<string> {
  const c = choice();
  return available && c.auto && c.names.length ? close(c.names).catch(() => "") : "";
}
