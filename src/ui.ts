/**
 * tokencode — terminal UI.
 *
 * Two implementations:
 *   - TerminalUI: interactive readline UI with streaming, spinner, parallel
 *     batch indicators, queued job notifications and Ctrl+C cancellation.
 *   - PlainUI: non-interactive output for -p / scripts / tests.
 *
 * Design rule: the UI never blocks the engine. Notifications that arrive
 * while the model is streaming are queued and flushed at safe points.
 */
import readline from "node:readline";
import { fmtMs, fmtTokens } from "./util";
import type { AgentUI } from "./agent";

const C = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[36m",
  magenta: "\x1b[35m",
  bold: "\x1b[1m",
};

function colorsEnabled(): boolean {
  return !process.env.NO_COLOR && (process.stdout as any).isTTY !== false && !!process.stdout.isTTY;
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export class TerminalUI implements AgentUI {
  private rl: readline.Interface;
  private busy = false;
  private statusText = "";
  private spinnerTimer: ReturnType<typeof setInterval> | null = null;
  private frame = 0;
  private pendingNotes: string[] = [];
  private cancelledOnce = false;
  private streaming = false;
  private lastWriteEndedWithNewline = true;
  private useColor = colorsEnabled();

  onInput: ((line: string) => void) | null = null;
  onCancelAttempt: (() => void) | null = null;
  onEof: (() => void) | null = null;
  private answer: ((ok: boolean) => void) | null = null;
  private asking: Promise<unknown> = Promise.resolve();

  approve(command: string, reason: string, signal: AbortSignal): Promise<boolean> {
    const next = this.asking.then(() => new Promise<boolean>((resolve) => {
      if (signal.aborted) return resolve(false);
      const done = (ok: boolean) => {
        this.answer = null;
        signal.removeEventListener("abort", deny);
        resolve(ok);
      };
      const deny = () => done(false);
      signal.addEventListener("abort", deny, { once: true });
      this.answer = done;
      this.eventLine(`? ${reason}: ${command.replace(/[\x00-\x1f\x7f-\x9f]/g, " ")}\n  allow? [y/N]`, C.yellow);
    }));
    this.asking = next;
    return next;
  }

  image(path: string): void {
    this.eventLine(`  image: ${path} (run with --gui to preview it)`, C.blue);
  }

  constructor() {
    this.rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
      prompt: `${this.useColor ? C.dim : ""}›${this.useColor ? C.reset : ""} `,
    });
    this.rl.on("line", (line) => {
      const t = line.trim();
      if (this.answer) {
        const answer = this.answer;
        this.answer = null;
        return answer(/^y(es)?$/i.test(t));
      }
      if (t.length > 0) this.cancelledOnce = false;
      this.onInput?.(t);
    });
    this.rl.on("SIGINT", () => {
      this.onCancelAttempt?.();
    });
    this.rl.on("close", () => {
      this.onEof?.();
    });
  }

  // ------------------------------------------------------------------ output

  private write(text: string): void {
    if (text.length > 0) this.lastWriteEndedWithNewline = text.endsWith("\n");
    process.stdout.write(text);
  }

  private eventLine(text: string, color = ""): void {
    this.clearStatus();
    this.write(`${color ? color : ""}${text}${color ? C.reset : ""}\n`);
    this.redrawStatus();
  }

  info(msg: string): void {
    this.eventLine(msg, C.dim);
  }

  warn(msg: string): void {
    this.eventLine(`⚠ ${msg}`, this.useColor ? C.yellow : "");
  }

  error(msg: string): void {
    this.eventLine(`✗ ${msg}`, this.useColor ? C.red : "");
  }

  note(msg: string): void {
    this.eventLine(`ℹ ${msg}`, this.useColor ? C.blue : "");
  }

  queueNote(msg: string): void {
    this.pendingNotes.push(msg);
    // If not busy (e.g. background job finished while idle), show immediately.
    if (!this.busy && !this.streaming) this.flushNotes();
  }

  flushNotes(): void {
    while (this.pendingNotes.length > 0) {
      const n = this.pendingNotes.shift()!;
      this.eventLine(`⚡ ${n}`, this.useColor ? C.magenta : "");
    }
  }

  // ---------------------------------------------------------------- streaming

  streamDelta(text: string): void {
    if (this.statusText) this.clearStatus();
    this.streaming = true;
    this.write(text);
  }

  reasoningDelta(_text: string): void {
    // Reasoning is intentionally not printed by default (kept in logs/metrics).
  }

  streamEnd(info: { ttftMs: number | null; tokensOut: number; tokensPerSec: number; finishReason: string; contextTokens: number | null; steps: number }): void {
    if (this.streaming && !this.lastWriteEndedWithNewline) this.write("\n");
    this.streaming = false;
    const ctxStr = info.contextTokens == null ? "" : ` · ctx ${fmtTokens(info.contextTokens)}`;
    this.write(
      `${this.useColor ? C.dim : ""}  · ${info.tokensOut} tok · ${info.tokensPerSec.toFixed(1)} tok/s · ttft ${info.ttftMs == null ? "?" : fmtMs(info.ttftMs)} · finish ${info.finishReason} · step ${info.steps}${ctxStr}${this.useColor ? C.reset : ""}\n`
    );
    this.flushNotes();
  }

  // ------------------------------------------------------------------- batch

  batchStart(total: number): void {
    if (total <= 0) return;
    this.showStatus(`${total} tool ops queued`);
  }

  toolStart(_name: string, _target: string): void {
    // status line carries the live count; individual starts stay quiet
  }

  toolEnd(name: string, target: string, ms: number, ok: boolean, brief: string): void {
    const mark = ok ? (this.useColor ? `${C.green}✓${C.reset}` : "✓") : this.useColor ? `${C.red}✗${C.reset}` : "✗";
    this.eventLine(`  ${mark} ${name} ${target}${brief ? ` · ${brief}` : ""} · ${fmtMs(ms)}`, this.useColor ? C.dim : "");
    this.updateStatusCount();
  }

  batchEnd(ops: number, ms: number, peakConcurrent: number): void {
    this.clearStatus();
    this.statusText = "";
    if (ops > 1) {
      this.write(`${this.useColor ? C.dim : ""}  · ${ops} ops in ${fmtMs(ms)} (peak ${peakConcurrent} concurrent)${this.useColor ? C.reset : ""}\n`);
    }
    this.flushNotes();
  }

  // ----------------------------------------------------------------- prompt

  prompt(): void {
    if (!this.busy) this.rl.prompt(true);
  }

  setBusy(b: boolean): void {
    if (b === this.busy) return;
    this.busy = b;
    if (b) {
      this.clearStatus();
      this.rl.setPrompt("");
    } else {
      this.stopSpinner();
      this.clearStatus();
      this.statusText = "";
      this.rl.setPrompt(`${this.useColor ? C.dim : ""}›${this.useColor ? C.reset : ""} `);
      this.flushNotes();
      this.rl.prompt(true);
    }
  }

  banner(lines: string[]): void {
    for (const l of lines) this.write(`${l}\n`);
    this.write("\n");
    this.rl.prompt(true);
  }

  close(): void {
    this.stopSpinner();
    try {
      this.rl.close();
    } catch {
      /* ignore */
    }
  }

  // ---------------------------------------------------------------- spinner

  private showStatus(text: string): void {
    this.statusText = text;
    this.startSpinner();
  }

  private updateStatusCount(): void {
    if (!this.statusText) return;
    const m = /^(\d+) tool ops · (\d+)\/(\d+) done/.exec(this.statusText);
    if (!m) return;
    this.statusText = `${m[1]} tool ops · ${Number(m[2]) + 1}/${m[3]} done`;
  }

  private startSpinner(): void {
    if (this.spinnerTimer) return;
    this.spinnerTimer = setInterval(() => {
      this.frame = (this.frame + 1) % SPINNER_FRAMES.length;
      this.renderStatus();
    }, 110);
    if (typeof this.spinnerTimer.unref === "function") this.spinnerTimer.unref();
    this.renderStatus();
  }

  private stopSpinner(): void {
    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
    }
  }

  private renderStatus(): void {
    if (!this.busy || !this.statusText) return;
    const spin = this.streaming ? "" : `${SPINNER_FRAMES[this.frame]} `;
    this.write(`\r\x1b[2K${this.useColor ? C.dim : ""}${spin}${this.statusText}${this.useColor ? C.reset : ""}`);
  }

  private clearStatus(): void {
    if (this.statusText || this.spinnerTimer) {
      this.write("\r\x1b[2K");
    }
  }

  private redrawStatus(): void {
    if (this.statusText && this.busy) this.renderStatus();
  }

  /** Called by engine on Ctrl+C: first press cancels, second exits. */
  handleCancel(): boolean {
    if (this.busy && !this.cancelledOnce) {
      this.cancelledOnce = true;
      return true; // engine cancels the run
    }
    return false; // engine quits
  }
}

// ---------------------------------------------------------------------------
// PlainUI — non-interactive
// ---------------------------------------------------------------------------

export class PlainUI implements AgentUI {
  private notes: string[] = [];
  constructor(private quiet = false) {}

  banner(lines: string[]): void {
    if (this.quiet) return;
    for (const l of lines) process.stdout.write(l + "\n");
  }
  info(msg: string): void {
    if (!this.quiet) process.stdout.write(msg + "\n");
  }
  warn(msg: string): void {
    if (!this.quiet) process.stdout.write(`⚠ ${msg}\n`);
  }
  error(msg: string): void {
    process.stderr.write(`✗ ${msg}\n`);
  }
  note(msg: string): void {
    if (!this.quiet) process.stdout.write(`ℹ ${msg}\n`);
  }
  queueNote(msg: string): void {
    this.notes.push(msg);
    if (!this.quiet) this.flushNotes();
  }
  flushNotes(): void {
    while (this.notes.length) process.stdout.write(`⚡ ${this.notes.shift()}\n`);
  }
  streamDelta(text: string): void {
    process.stdout.write(text);
  }
  reasoningDelta(_t: string): void {}
  streamEnd(info: { ttftMs: number | null; tokensOut: number; tokensPerSec: number; finishReason: string; contextTokens: number | null; steps: number }): void {
    if (this.quiet) return;
    process.stdout.write(`\n  · ${info.tokensOut} tok · ${info.tokensPerSec.toFixed(1)} tok/s · step ${info.steps}\n`);
  }
  batchStart(_t: number): void {}
  toolStart(_n: string, _t2: string): void {}
  toolEnd(name: string, target: string, ms: number, ok: boolean, brief: string): void {
    if (this.quiet) return;
    process.stdout.write(`  ${ok ? "✓" : "✗"} ${name} ${target}${brief ? ` · ${brief}` : ""} · ${fmtMs(ms)}\n`);
  }
  batchEnd(ops: number, ms: number, peak: number): void {
    if (this.quiet || ops <= 1) return;
    process.stdout.write(`  · ${ops} ops in ${fmtMs(ms)} (peak ${peak} concurrent)\n`);
  }
  prompt(): void {}
  setBusy(_b: boolean): void {}
  close(): void {}
  handleCancel(): boolean {
    return false;
  }
}
