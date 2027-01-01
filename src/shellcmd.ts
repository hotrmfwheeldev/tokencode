/** Cross-platform shell selection and process-tree killing. */
import { spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";

export const isWindows = process.platform === "win32";

export function defaultShell(): string {
  if (!isWindows) return "/bin/bash";
  // Models write bash far better than cmd, so prefer Git Bash when it is installed.
  const bash = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].map((d) => `${d}\\Git\\bin\\bash.exe`).find((p) => fs.existsSync(p));
  return bash ?? process.env.ComSpec ?? "cmd.exe";
}

export function shellArgs(shell: string, command: string): { args: string[]; verbatim: boolean } {
  if (/cmd(\.exe)?$/i.test(shell)) return { args: ["/d", "/s", "/c", `"${command}"`], verbatim: true };
  return { args: ["-c", command], verbatim: false };
}

export function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    if (!isWindows) process.kill(-child.pid, signal);
    else if (child.exitCode === null) spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true });
  } catch { /* already gone */ }
}
