/** Double-click behaviour: pick a project folder, open the browser, load a model. */
import { spawn, spawnSync } from "node:child_process";
import os from "node:os";

export function pickFolder(): string {
  if (process.platform !== "win32") return process.cwd();
  const script = "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = 'Choose the project folder for tokencode'; if ($d.ShowDialog((New-Object System.Windows.Forms.Form -Property @{TopMost = $true})) -eq 'OK') { [Console]::OutputEncoding = [Text.Encoding]::UTF8; Write-Output $d.SelectedPath }";
  const r = spawnSync("powershell.exe", ["-NoProfile", "-STA", "-Command", script], { encoding: "utf8" });
  const chosen = r.stdout?.trim();
  if (!chosen) throw new Error("no project folder was chosen");
  return chosen;
}

/** Started by tokencode-window.exe, which shows the page itself. */
export const inWindow = process.env.TOKENCODE_WINDOW === "1";

export function openBrowser(url: string): void {
  const [cmd, args] = process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
    : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  spawn(cmd as string, args as string[], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
}

export const noModelsHelp = `No GGUF models were found. Put a .gguf file in ${os.homedir()}/models (or download one with LM Studio), then reload this page.`;
