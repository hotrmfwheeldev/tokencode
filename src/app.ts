/** Double-click behaviour: pick a project folder, open the browser, load a model. */
import { spawn, spawnSync } from "node:child_process";
import os from "node:os";

const CHOOSE = "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = 'Choose the project folder for tokencode'; if ($d.ShowDialog((New-Object System.Windows.Forms.Form -Property @{TopMost = $true})) -eq 'OK') { [Console]::OutputEncoding = [Text.Encoding]::UTF8; Write-Output $d.SelectedPath }";
export function pickFolder(): string {
  if (process.platform !== "win32") return process.cwd();
  const r = spawnSync("powershell.exe", ["-NoProfile", "-STA", "-Command", CHOOSE], { encoding: "utf8" });
  const chosen = r.stdout?.trim();
  if (!chosen) throw new Error("no project folder was chosen");
  return chosen;
}

/** The same without holding up the page meanwhile. "": closed without a choice. */
export async function chooseFolder(): Promise<string> {
  const p = Bun.spawn(["powershell.exe", "-NoProfile", "-STA", "-Command", CHOOSE], { stdin: "ignore", stdout: "pipe", stderr: "pipe" }); // "windowsHide" would hide the dialog too
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (!out.trim() && err.trim()) throw new Error(`The folder dialog could not be opened: ${err.trim().split("\n")[0]}`);
  return out.trim();
}

/** Started by tokencode-window.exe, which shows the page itself. */
export const inWindow = process.env.TOKENCODE_WINDOW === "1";

export function openBrowser(url: string): void {
  const [cmd, args] = process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
    : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  spawn(cmd as string, args as string[], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
}

export const noModelsHelp = `No GGUF models were found. Put a .gguf file in ${os.homedir()}/models (or download one with LM Studio), then reload this page.`;
