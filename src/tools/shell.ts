/**
 * tokencode — run_shell tool.
 *
 * Executes shell commands with cwd validation, output capture (head+tail),
 * timeouts and foreground/background modes. Background commands return a job
 * id immediately; the agent keeps working and inspects with check_job.
 */
import type { ToolContext, ToolDef, ToolResult } from "../types";
import { riskOf } from "./risk";
import { condense } from "./condense";
import { clamp, fmtMs, headTail, relTo, safeResolve } from "../util";

export const runShellTool: ToolDef = {
  name: "run_shell",
  description:
    "Run a shell command in the workspace. Captures stdout/stderr and exit code. Set background:true for long-running commands (builds, tests, servers, big installs) — you get a job_id immediately and continue other work; check results with check_job. Use independent:true only for query-only commands that must not wait for pending file edits.",
  kind: "shell",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "Shell command line to execute." },
      cwd: { type: "string", description: "Working directory relative to workspace root (default: root)." },
      background: { type: "boolean", description: "Run as a background job and return the job id immediately." },
      timeout_ms: { type: "integer", description: "Foreground timeout in ms (default 120000, max 600000)." },
      independent: { type: "boolean", description: "Query-only command that may start before pending file edits land." },
    },
    required: ["command"],
  },
  async run(args: any, ctx: ToolContext): Promise<ToolResult> {
    if (!args || typeof args.command !== "string" || args.command.trim() === "") {
      return { ok: false, output: "run_shell requires `command` (non-empty string)" };
    }
    if (/\0/.test(args.command)) return { ok: false, output: "command contains a null byte" };

    let cwd: string;
    try {
      cwd = args.cwd ? safeResolve(ctx.root, String(args.cwd), { mustExist: true, allowRoot: true }) : ctx.root;
    } catch (err: any) {
      return { ok: false, output: `invalid cwd: ${err?.message ?? err}` };
    }
    try {
      if (!(await (await import("node:fs/promises")).stat(cwd)).isDirectory?.()) {
        // stat().isDirectory check (defensive)
      }
    } catch {
      return { ok: false, output: `cwd does not exist: ${args.cwd}` };
    }

    const cmd = args.command;
    const risk = riskOf(cmd, ctx.root);
    if (ctx.cfg.approval === "all" || (ctx.cfg.approval === "risky" && risk)) {
      if (!(await ctx.approve?.(cmd, risk ?? "shell command"))) {
        return { ok: false, output: `not executed: the user did not approve this command (${risk ?? "approval required"}). Do not work around the refusal.` };
      }
      if (ctx.signal.aborted) return { ok: false, output: "cancelled before start" };
    }

    // ------------------------------------------------------------- background
    if (args.background === true) {
      let view;
      try {
        view = ctx.jobs.spawn(cmd, cwd, { source: "agent" });
      } catch (err: any) {
        return { ok: false, output: `failed to start background job: ${err?.message ?? err}` };
      }
      return {
        ok: true,
        output: `started background job ${view.id}\ncommand: ${cmd}\ncwd: ${relTo(ctx.root, cwd)}\nnext: check_job {job_id:"${view.id}", wait_ms:3000} when you need the result; you will also be notified when it finishes.`,
        meta: { jobId: view.id, background: true },
      };
    }

    // ------------------------------------------------------------- foreground
    const timeoutMs = clamp(Math.floor(args?.timeout_ms ?? ctx.cfg.shellTimeoutMs), 1000, 600_000);
    let view;
    try {
      view = ctx.jobs.spawn(cmd, cwd, { source: "shell", timeoutMs });
    } catch (err: any) {
      return { ok: false, output: `failed to spawn command: ${err?.message ?? err}` };
    }
    const { job, finished } = await ctx.jobs.wait(view.id, timeoutMs, ctx.signal);

    if (!finished && ctx.signal.aborted) {
      ctx.jobs.kill(view.id, "SIGKILL");
      return { ok: false, output: `cancelled before completion: ${cmd}`, meta: { jobId: view.id, cancelled: true } };
    }

    const duration = (job.endedAt ?? Date.now()) - job.startedAt;
    const late = !finished || (job.status === "killed" && duration >= timeoutMs); // it can be gone before the wait for it ends
    const outCap = Math.max(500, Math.floor(ctx.cfg.shellOutputCapChars * 0.7));
    const errCap = Math.floor(ctx.cfg.shellOutputCapChars * 0.3);
    const stdout = headTail(condense(cmd, ctx.jobs.tail(view.id, "out", outCap * 4)), outCap);
    const stderr = headTail(condense(cmd, ctx.jobs.tail(view.id, "err", errCap * 4)), errCap);

    const parts: string[] = [`$ ${cmd}`, `cwd: ${relTo(ctx.root, cwd)}`];
    if (late) parts.push(`TIMEOUT after ${fmtMs(timeoutMs)} — process was killed; partial output follows`);
    else parts.push(`exit ${job.exitCode ?? "?"} · ${fmtMs(duration)}${job.status === "killed" ? " · killed" : ""}`);
    if (stdout.text.trim()) parts.push(`--- stdout ---\n${stdout.text}`);
    if (stderr.text.trim()) parts.push(`--- stderr ---\n${stderr.text}`);
    if (!stdout.text.trim() && !stderr.text.trim()) parts.push("(no output)");

    ctx.markRepoDirty(); // any command may change repository state
    return {
      ok: finished && job.status === "done",
      output: parts.join("\n"),
      meta: { jobId: view.id, exitCode: job.exitCode, ms: duration, timedOut: late },
    };
  },
};
