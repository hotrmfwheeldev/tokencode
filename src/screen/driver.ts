/** Runs helper.cs, the small Windows program that sees and controls the desktop. */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fnv1a } from "../util";
import source from "./helper.cs" with { type: "text" };

export interface ScreenDriver {
  /** Resolves with the reply, or rejects with its error. Aborting stops the helper. */
  call(op: string, args?: Record<string, unknown>, signal?: AbortSignal): Promise<any>;
  close(): void;
}

const run = (cmd: string, args: string[]) => new Promise<{ code: number | null; out: string }>((resolve) => {
  const p = spawn(cmd, args, { windowsHide: true });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  p.on("error", (e) => resolve({ code: -1, out: e.message }));
  p.on("close", (code) => resolve({ code, out }));
});

/** Compile once per version with the C# compiler that is part of Windows. */
export async function buildHelper(): Promise<string> {
  const text = source as unknown as string;
  const dir = path.join(process.env.TOKENCODE_HOME ?? path.join(os.homedir(), ".tokencode"), "screen");
  const exe = path.join(dir, `tokencode-screen-${fnv1a(text)}.exe`);
  if (fs.existsSync(exe)) return exe;
  const net = path.join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET");
  const base = ["FrameworkArm64", "Framework64", "Framework"].map((d) => path.join(net, d, "v4.0.30319")).find((d) => fs.existsSync(path.join(d, "csc.exe")));
  if (!base) throw new Error("The C# compiler that comes with Windows (.NET Framework 4) was not found.");
  fs.mkdirSync(dir, { recursive: true });
  const cs = path.join(dir, "helper.cs"), tmp = path.join(dir, `build-${process.pid}.exe`);
  fs.writeFileSync(cs, text);
  const refs = ["System.dll", "System.Core.dll", "System.Drawing.dll", "System.Web.Extensions.dll", "Microsoft.CSharp.dll", "WPF\\WindowsBase.dll", "WPF\\UIAutomationClient.dll", "WPF\\UIAutomationTypes.dll"];
  const r = await run(path.join(base, "csc.exe"), ["/nologo", "/optimize", "/target:exe", `/out:${tmp}`, ...refs.map((f) => `/r:${path.join(base, f)}`), cs]);
  if (r.code !== 0) throw new Error(`Could not build the screen helper: ${r.out.trim().slice(0, 600)}`);
  fs.renameSync(tmp, exe);
  return exe;
}

export class HelperDriver implements ScreenDriver {
  private child: ChildProcess | null = null;
  private waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private next = 0;

  constructor(private command: string, private args: string[] = []) {}

  private start(): ChildProcess {
    if (this.child) return this.child;
    const child = spawn(this.command, this.args, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    let buf = "";
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (d: string) => {
      buf += d;
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let r: any;
        try { r = JSON.parse(line); } catch { continue; }
        const w = this.waiting.get(r.n);
        this.waiting.delete(r.n);
        if (r.ok) w?.resolve(r);
        else w?.reject(new Error(r.error));
      }
    });
    const gone = (why: string) => {
      if (this.child !== child) return;
      this.child = null;
      for (const w of this.waiting.values()) w.reject(new Error(why));
      this.waiting.clear();
    };
    child.stdin!.on("error", () => {});
    child.on("error", (e) => gone(`the screen helper could not start: ${e.message}`));
    child.on("close", () => gone("the screen helper stopped"));
    return (this.child = child);
  }

  call(op: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<any> {
    if (signal?.aborted) return Promise.reject(new Error("cancelled"));
    return new Promise((resolve, reject) => {
      const n = ++this.next;
      const stop = (why: string) => { finish(); this.waiting.delete(n); this.close(); reject(new Error(why)); };
      const abort = () => stop("cancelled");
      const timer = setTimeout(() => stop(`the screen helper did not answer (${op})`), 45_000);
      const finish = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); };
      signal?.addEventListener("abort", abort, { once: true });
      this.waiting.set(n, { resolve: (v) => { finish(); resolve(v); }, reject: (e) => { finish(); reject(e); } });
      this.start().stdin!.write(JSON.stringify({ ...args, op, n }) + "\n");
    });
  }

  close(): void {
    const child = this.child;
    this.child = null;
    for (const w of this.waiting.values()) w.reject(new Error("the screen helper stopped"));
    this.waiting.clear();
    // Let a drag or key press end first, so no button stays held. Without input the helper then exits.
    child?.stdin?.end();
    if (child) setTimeout(() => child.kill(), 400).unref();
  }
}
