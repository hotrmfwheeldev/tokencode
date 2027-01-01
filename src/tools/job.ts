/**
 * tokencode — check_job tool.
 *
 * Inspect background jobs: list all, or wait for one job up to wait_ms and
 * get status + captured output. Designed so the model can wait efficiently
 * in ONE call instead of polling repeatedly.
 */
import type { ToolContext, ToolDef, ToolResult } from "../types";
import { clamp, fmtMs } from "../util";

export const checkJobTool: ToolDef = {
  name: "check_job",
  description:
    "Check background job(s). Without job_id: list all jobs. With job_id: optionally wait up to wait_ms (max 30000) for completion, then report status, exit code and output tail. Prefer one check_job with wait_ms over repeated polling.",
  kind: "job",
  parameters: {
    type: "object",
    properties: {
      job_id: { type: "string", description: "Job id like j1 (omit to list all jobs)." },
      wait_ms: { type: "integer", description: "Wait up to this many ms for the job to finish before reporting (default 0, max 30000)." },
    },
  },
  async run(args: any, ctx: ToolContext): Promise<ToolResult> {
    const jobs = ctx.jobs;

    if (!args?.job_id) {
      const all = jobs.list();
      if (all.length === 0) return { ok: true, output: "no background jobs" };
      const lines = all.map((j) => {
        const dur = (j.endedAt ?? Date.now()) - j.startedAt;
        const exit = j.exitCode == null ? "-" : String(j.exitCode);
        return `${j.id.padEnd(5)} ${j.status.padEnd(8)} exit ${exit.padEnd(4)} ${fmtMs(dur).padEnd(8)} ${j.command.slice(0, 80)}${j.command.length > 80 ? "…" : ""}`;
      });
      return { ok: true, output: `jobs:\n${lines.join("\n")}` };
    }

    const id = String(args.job_id);
    const existing = jobs.get(id);
    if (!existing) {
      const ids = jobs.list().map((j) => j.id).join(", ");
      return { ok: false, output: `unknown job ${id}${ids ? ` — known jobs: ${ids}` : " — no jobs have been started"}` };
    }

    const waitMs = clamp(Math.floor(args?.wait_ms ?? 0), 0, 30_000);
    const { job, finished } = await jobs.wait(id, waitMs, ctx.signal);

    const dur = (job.endedAt ?? Date.now()) - job.startedAt;
    const lines = [`job ${job.id}: ${job.status}${job.exitCode != null ? ` · exit ${job.exitCode}` : ""} · ${fmtMs(dur)} · ${job.command}`];
    if (job.endedAt == null && !finished) lines.push(`(still running after ${fmtMs(waitMs)} wait — check again later or continue other work)`);
    const out = jobs.tail(id, "both", 4000);
    if (out.trim()) lines.push("--- output ---", out);
    return {
      ok: true,
      output: lines.join("\n"),
      meta: { jobId: id, status: job.status, exitCode: job.exitCode, finished },
    };
  },
};
