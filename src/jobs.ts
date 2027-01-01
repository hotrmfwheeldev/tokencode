import { isWindows, killTree, shellArgs } from "./shellcmd";
/**
 * tokencode — background job manager.
 *
 * Long-running commands (builds, tests, dev servers, big searches) run as
 * tracked jobs. `spawn` returns a job id immediately; the agent continues
 * other work and inspects results with check_job (or gets notified through
 * the UI when a job finishes).
 */
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import type { JobManagerLike, JobView, Logger } from "./types";
import { headTail, nextSeq } from "./util";

/** Rolling capture buffer: keeps head + tail of a stream without unbounded growth. */
class RingBuffer {
  private head = "";
  private tail = "";
  private total = 0;
  constructor(private cap: number) {}

  push(chunk: string): void {
    this.total += chunk.length;
    const headBudget = Math.floor(this.cap * 0.6);
    if (this.head.length < headBudget) {
      const take = Math.min(headBudget - this.head.length, chunk.length);
      this.head += chunk.slice(0, take);
      chunk = chunk.slice(take);
    }
    if (chunk.length > 0) {
      // Reserve room for the elision marker; always keep a meaningful tail.
      const markerAllowance = Math.min(500, Math.floor(this.cap * 0.1));
      const tailCap = Math.max(200, this.cap - headBudget - markerAllowance);
      this.tail = (this.tail + chunk).slice(-tailCap);
    }
  }

  text(): string {
    if (this.total <= this.cap) return this.head + this.tail;
    const omitted = Math.max(0, this.total - this.head.length - this.tail.length);
    return `${this.head}\n... [${omitted} chars omitted] ...\n${this.tail}`;
  }

  get length(): number {
    return this.total;
  }
}

interface InternalJob extends JobView {
  out: RingBuffer;
  err: RingBuffer;
  proc: ChildProcess;
  waiters: Array<(r: { job: JobView; finished: boolean }) => void>;
  killedByUs: boolean;
  timeoutTimer: NodeJS.Timeout | null;
}

export class JobManager implements JobManagerLike {
  private jobs = new Map<string, InternalJob>();
  private seq = 0;
  private maxJobs: number;
  private outCap: number;
  private shellPath: string;

  constructor(
    private log: Logger,
    opts?: { maxJobs?: number; outCap?: number; shell?: string; onDone?: (job: JobView, note: string) => void }
  ) {
    this.maxJobs = opts?.maxJobs ?? 32;
    this.outCap = opts?.outCap ?? 64_000;
    this.shellPath = opts?.shell ?? "/bin/bash";
    this.onDone = opts?.onDone;
  }

  private onDone?: (job: JobView, note: string) => void;

  spawn(command: string, cwd: string, opts?: { source?: string; timeoutMs?: number }): JobView {
    // Prune finished jobs if we are at capacity.
    const running = [...this.jobs.values()].filter((j) => j.status === "running");
    if (running.length >= this.maxJobs) {
      throw new Error(`too many running background jobs (${running.length}); kill some with /kill or check_job first`);
    }
    this.seq += 1;
    const id = `j${this.seq}`;

    let proc: ChildProcess;
    try {
      const sh = shellArgs(this.shellPath, command);
      proc = nodeSpawn(this.shellPath, sh.args, {
        windowsVerbatimArguments: sh.verbatim,
        windowsHide: true,
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        detached: !isWindows, // own process group so we can kill children too
        env: { ...process.env, TOKENCODE_JOB_ID: id },
      });
    } catch (err: any) {
      throw new Error(`failed to spawn shell: ${err?.message ?? err}`);
    }

    const job: InternalJob = {
      id,
      command,
      cwd,
      status: "running",
      exitCode: null,
      startedAt: Date.now(),
      endedAt: null,
      source: opts?.source ?? "agent",
      out: new RingBuffer(this.outCap),
      err: new RingBuffer(this.outCap),
      proc,
      waiters: [],
      killedByUs: false,
      timeoutTimer: null,
    };
    this.jobs.set(id, job);
    this.log.event("job.spawn", { id, command, cwd, pid: proc.pid });

    const pump = async (stream: NodeJS.ReadableStream | null, buf: RingBuffer) => {
      if (!stream) return;
      try {
        for await (const chunk of stream as AsyncIterable<Buffer>) {
          buf.push(chunk.toString("utf8"));
        }
      } catch {
        /* stream torn down (kill) — expected */
      }
    };
    void pump(proc.stdout, job.out);
    void pump(proc.stderr, job.err);

    if (opts?.timeoutMs && opts.timeoutMs > 0) {
      job.timeoutTimer = setTimeout(() => {
        if (job.status === "running") {
          this.kill(id, "SIGTERM");
          job.err.push(`\n[tokencode] job timed out after ${opts.timeoutMs}ms and was killed\n`);
        }
      }, opts.timeoutMs);
      if (typeof job.timeoutTimer.unref === "function") job.timeoutTimer.unref();
    }

    proc.on("error", (err) => {
      job.err.push(`\n[tokencode] process error: ${err.message}\n`);
      this.finalize(job, null);
    });

    proc.on("exit", (code, signal) => {
      this.finalize(job, code, signal ?? undefined);
    });

    return this.view(job);
  }

  private finalize(job: InternalJob, code: number | null, signal?: string) {
    if (job.status !== "running") return;
    if (job.timeoutTimer) clearTimeout(job.timeoutTimer);
    job.endedAt = Date.now();
    job.exitCode = code;
    if (job.killedByUs || signal === "SIGKILL" || signal === "SIGTERM") {
      job.status = "killed";
    } else {
      job.status = code === 0 ? "done" : "failed";
    }
    const ms = job.endedAt - job.startedAt;
    this.log.event("job.exit", { id: job.id, status: job.status, exitCode: code, ms, signal: signal ?? null });
    for (const w of job.waiters) w({ job: this.view(job), finished: true });
    job.waiters = [];
    try {
      this.onDone?.(this.view(job), `job ${job.id} (${job.command}) → ${job.status}${job.exitCode != null ? ` · exit ${job.exitCode}` : ""} · ${Math.round(ms / 100) / 10}s`);
    } catch {
      /* UI notification must never break job management */
    }
  }

  get(id: string): JobView | undefined {
    const j = this.jobs.get(id);
    return j ? this.view(j) : undefined;
  }

  list(): JobView[] {
    const views = [...this.jobs.values()].map((j) => this.view(j));
    views.sort((a, b) => a.startedAt - b.startedAt);
    // Keep memory bounded: prune oldest finished jobs beyond 20.
    const finished = views.filter((v) => v.status !== "running");
    if (finished.length > 20) {
      for (const v of finished.slice(0, finished.length - 20)) this.jobs.delete(v.id);
    }
    return views;
  }

  tail(id: string, stream: "out" | "err" | "both", maxChars: number): string {
    const j = this.jobs.get(id);
    if (!j) return "";
    const parts: string[] = [];
    if (stream === "out" || stream === "both") parts.push(headTail(j.out.text(), maxChars).text);
    if (stream === "err" || stream === "both") parts.push(headTail(j.err.text(), Math.min(maxChars, 4000)).text);
    return parts.filter((p) => p.length > 0).join("\n--- stderr ---\n");
  }

  kill(id: string, sig = "SIGTERM"): boolean {
    const j = this.jobs.get(id);
    if (!j || j.status !== "running") return false;
    j.killedByUs = true;
    const pid = j.proc.pid;
    if (pid) {
      try {
        if (isWindows) killTree(j.proc, sig as NodeJS.Signals);
      else process.kill(-pid, sig); // kill the whole process group (detached:true)
      } catch {
        try {
          j.proc.kill(sig as any);
        } catch {
          /* already dead */
        }
      }
      // Escalate to SIGKILL shortly after a graceful TERM.
      if (sig !== "SIGKILL") {
        setTimeout(() => {
          if (j.status === "running") {
            try {
              if (isWindows) killTree(j.proc, "SIGKILL");
              else process.kill(-pid, "SIGKILL");
            } catch {
              try {
                j.proc.kill("SIGKILL");
              } catch {
                /* gone */
              }
            }
          }
        }, 2000).unref?.();
      }
    }
    this.log.event("job.kill", { id, sig });
    return true;
  }

  /** Resolve waiters immediately; also used at shutdown. */
  disposeAll(): void {
    for (const [id, j] of this.jobs) {
      if (j.status === "running") {
        this.kill(id, "SIGTERM");
      }
    }
  }

  wait(id: string, timeoutMs: number, signal?: AbortSignal): Promise<{ job: JobView; finished: boolean }> {
    const j = this.jobs.get(id);
    if (!j) return Promise.resolve({ job: this.view(), finished: false });
    if (j.status !== "running") return Promise.resolve({ job: this.view(j), finished: true });
    return new Promise((resolve) => {
      let done = false;
      const waiter = (r: { job: JobView; finished: boolean }) => {
        if (done) return;
        done = true;
        cleanup();
        resolve(r);
      };
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        cleanup();
        resolve({ job: this.view(j), finished: false });
      }, Math.max(0, timeoutMs));
      const onAbort = () => {
        if (done) return;
        done = true;
        cleanup();
        resolve({ job: this.view(j), finished: false });
      };
      function cleanup() {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      j.waiters.push(waiter);
    });
  }

  private view(j?: InternalJob): JobView {
    if (!j) {
      return { id: "", command: "", cwd: "", status: "killed", exitCode: null, startedAt: 0, endedAt: null, source: "" };
    }
    return {
      id: j.id,
      command: j.command,
      cwd: j.cwd,
      status: j.status,
      exitCode: j.exitCode,
      startedAt: j.startedAt,
      endedAt: j.endedAt,
      source: j.source,
    };
  }
}
