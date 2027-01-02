/**
 * tokencode — the agent reasoning loop.
 *
 * Turn flow:
 *   user message → [inference → tool calls → parallel execution → results →
 *   automatic continuation] × maxSteps → summary
 *
 * The loop continues WITHOUT user input after tool results. Cancellation,
 * repeated-call loop guards and compaction happen at safe points.
 */
import { justTalk, smallTalk, TALK } from "./talk";
import { ACT, asks, circling, parts, SAY, SHOWN } from "./reply";
import { LOOK_UP, routine, RUN_IT, thorough, useTools } from "./thinking";
import { plainUrl, WEB_TOOLS } from "./web";
import { typoNote, typos } from "./typos";
import { finishCall } from "./inference/cutoff";
import { bareCalls } from "./inference/strictcalls";
import { LOOSER } from "./inference/loops";
import fs from "node:fs";
import type { ChatMessage, Config, Logger, ToolCall, ToolContext, TurnResult } from "./types";
import { InferError } from "./types";
import type { Metrics } from "./metrics";
import { InferenceClient } from "./inference/client";
import { Scheduler, type SchedulerUI } from "./scheduler";
import { ToolRegistry } from "./tools";
import type { ContextManager } from "./context";
import { RepoScanner, type RepoScan } from "./repo";
import { IMAGE_TYPES } from "./tools/extra";
import { condense, shorten } from "./tools/condense";
import { attachment, suggestVerify } from "./speed";
import { buildEnvMessage, systemMessage } from "./prompt";
import { safeResolve, fnv1a } from "./util";
import { JobManager } from "./jobs";
import { LockManager } from "./locks";
import { EditLog, describeUndo } from "./undo";
import { Gates, Proofs } from "./gates";
import { Shown } from "./unseen";
import { briefFor, findingsText } from "./review";

export interface AgentUI extends SchedulerUI {
  streamDelta(text: string): void;
  reasoningDelta(text: string): void;
  /** Takes `text` back from the end of what was shown last, as it belongs elsewhere. */
  takeBack?(text: string): void;
  /** One more token was written, whatever it is for. */
  wrote?(): void;
  streamEnd(info: { ttftMs: number | null; tokensOut: number; tokensPerSec: number; finishReason: string; contextTokens: number | null; steps: number }): void;
  note(text: string): void;
  queueNote(text: string): void;
  flushNotes(): void;
  warn(text: string): void;
  error(text: string): void;
  approve?(command: string, reason: string, signal: AbortSignal): Promise<boolean>;
  image?(path: string): void;
  /** What is going on right now, in words. `part` is how much of it is done, 0 to 1. */
  now?(text: string, part?: number): void;
  /** The chat fills this many tokens now. */
  filled?(tokens: number): void;
}

const VERBS: Record<string, [string, string]> = {
  edit_file: ["Writing changes to", "Saving"], read_file: ["Choosing what to read:", "Reading"], list_files: ["Choosing a folder:", "Listing files"], outline: ["Choosing what to read:", "Reading the outline of"],
  search_code: ["Writing a search:", "Searching for"], run_shell: ["Writing a command:", "Running"], check_job: ["Checking a background job", "Checking a background job"], verify: ["", "Checking the edits with"],
  search_web: ["Writing a web search:", "Searching the web for"], read_page: ["Choosing a page:", "Reading"],
  rough_cut: ["Planning a cut of", "Cutting"], view_image: ["Choosing an image:", "Looking at"], make_media: ["Describing", "Making"], screen_look: ["Looking at the screen", "Looking at the screen"], screen_do: ["Planning the next clicks", "Using the screen"],
};
const tidy = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 90);
export const doing = (name: string, target: string) => tidy(`${VERBS[name]?.[1] ?? `Running ${name}:`} ${target}`);
/** The path or command may be there before the rest of the arguments. */
export function writingCall(name: string, args: string): string {
  const target = args.match(/"(?:path|command|pattern|query|url)"\s*:\s*"((?:[^"\\]|\\.)*)/)?.[1]?.replace(/\\[nt]/g, " ").replace(/\\(.)/g, "$1") ?? "", lines = args.split("\\n").length;
  return `${tidy(`${VERBS[name]?.[0] ?? `Preparing ${name}:`} ${target}`).replace(/:$/, "")}${name === "edit_file" && lines > 1 ? `, ${lines} lines` : ""}`;
}

export interface AgentDeps {
  cfg: Config;
  client: InferenceClient;
  registry: ToolRegistry;
  scheduler: Scheduler;
  jobs: JobManager;
  locks: LockManager;
  metrics: Metrics;
  repo: RepoScanner;
  log: Logger;
  /** ms before a step is tried again after the engine failed */
  waits?: number[];
}

/** Besides edit_file, what makes something new. */
const MAKES = new Set(["make_media", "rough_cut", "screen_do"]);
const CLOSE = "Do not call any more tools. Tell the user in a few short sentences what is done, what you found out, and what is still open.";

/** The engine failed, not the request, so the same step may work the next time. Nothing of a failed step is in the conversation. */
const passing = (e: unknown) => !(e instanceof InferError) || e.kind === "network" || e.kind === "timeout" || (e.kind === "http" && ((e.status ?? 0) >= 500 || e.status === 429 || e.status === 408));
const pause = (ms: number, signal: AbortSignal) => new Promise<void>((done) => { const end = () => { clearTimeout(t); signal.removeEventListener("abort", end); done(); }, t = setTimeout(end, ms); signal.addEventListener("abort", end); });

const amount = (done: number, total: number, rate: number) => `${done.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} tokens${rate >= 1 ? `, ${Math.round(rate).toLocaleString("en-US")} per second` : ""}`;

export class Agent {
  private controller: AbortController | null = null;
  private lastSig = "";
  private lastSigCount = 0;
  /** Edits of the last task that changed files. */
  private edits: EditLog | null = null;
  /** What this project's own checks said, also in earlier tasks. */
  private proofs = new Proofs();
  private proofsOf = "";

  constructor(private deps: AgentDeps, private ui: AgentUI) {}

  get busy(): boolean {
    return this.controller !== null;
  }

  cancel(): void {
    this.controller?.abort();
  }

  /** What undo would take back in the open project, or null. */
  undoable(): { id: string; files: ReturnType<EditLog["list"]> } | null {
    const root = this.deps.repo.current?.root;
    if (this.busy || !this.edits?.size || !root || fs.realpathSync.native(root) !== this.edits.root) return null;
    return { id: this.edits.id, files: this.edits.list() };
  }

  /** Take back the last task's edits and tell the model. Returns a message for the user. */
  undo(ctxMgr: ContextManager, id?: string): string {
    const target = this.undoable();
    if (!target) throw new Error("There are no edits to undo.");
    if (id !== undefined && id !== target.id) throw new Error("A newer task has run since. Press Undo again.");
    const result = this.edits!.undo();
    this.deps.repo.markDirty();
    this.deps.log.event("undo", result);
    if (result.restored.length) {
      ctxMgr.addNote(`the user undid your edits. These files are back to how they were before that task: ${result.restored.join(", ")}. Read them again before editing.`);
    }
    return describeUndo(result);
  }

  /** Wire the context manager (kept separate to ease testing). */
  /** The user's own check, run after edits so it costs no extra model request. */
  /** One answer to the chat and `text`, which both stay out of the chat. */
  async ask(ctxMgr: ContextManager, text: string, sampling: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    const r = await this.deps.client.chat({
      messages: [...ctxMgr.messages(), { role: "user", content: text }], tools: this.deps.registry.toOpenAI(), noTools: true, sampling, signal,
      onRead: (done, total, rate) => this.ui.now?.(`Reading the conversation, ${amount(done, total, rate)}`, done / total),
    });
    return r.content;
  }
  /** Files changed outside a turn. */
  changed(): void { this.deps.repo.markDirty(); }
  /** Runs the user's check. */
  async check(ctx: Pick<ToolContext, "jobs" | "root" | "cfg" | "signal">): Promise<{ ok: boolean; output: string }> {
    const command = ctx.cfg.verify;
    this.ui.toolStart("verify", command);
    this.ui.now?.(doing("verify", command));
    const started = Date.now();
    let ok = false;
    let output = "";
    try {
      const view = ctx.jobs.spawn(command, ctx.root, { source: "shell", timeoutMs: ctx.cfg.shellTimeoutMs });
      const { job, finished } = await ctx.jobs.wait(view.id, ctx.cfg.shellTimeoutMs, ctx.signal);
      if (!finished) ctx.jobs.kill(view.id, "SIGKILL");
      ok = finished && job.status === "done";
      const text = condense(command, ["out", "err"].map((s) => ctx.jobs.text(view.id, s as "out" | "err")).filter(Boolean).join("\n--- stderr ---\n"));
      output = ok ? text.slice(-400) : shorten(text, 5000);
    } catch (err: any) {
      output = String(err?.message ?? err);
    }
    this.ui.toolEnd("verify", command, Date.now() - started, ok, ok ? "passed" : "failed");
    return { ok, output };
  }
  private async verify(ctx: ToolContext, ctxMgr: ContextManager): Promise<{ ok: boolean; output: string }> {
    const { ok, output } = await this.check(ctx);
    ctx.markRepoDirty();
    if (!ctx.signal.aborted) ctxMgr.addNote(`ran \`${ctx.cfg.verify}\` after your edits: ${ok ? "PASSED. Do not run it again." : "FAILED. Fix the cause."}\n${output}`);
    return { ok, output };
  }

  /** Reads the conversation ahead while the user is still typing. Only for a server on this computer, where it is free. */
  /** True once it has read everything. */
  async warm(ctxMgr: ContextManager, signal: AbortSignal): Promise<boolean> {
    const { cfg, client, registry } = this.deps;
    if (!/^(127\.0\.0\.1|localhost|\[::1\])$/.test(new URL(cfg.endpoint).hostname)) return false;
    try {
      await client.warm(ctxMgr.messages(), registry.toOpenAI(), signal, (done, total, rate) => !signal.aborted && this.ui.now?.(`Reading ahead while you type, ${amount(done, total, rate)}`, done / total));
      return !signal.aborted;
    } catch { return false; /* only a head start */ } finally { if (!signal.aborted) this.ui.now?.(""); }
  }

  async runTurn(userText: string, ctxMgr: ContextManager, ctxOverrides?: Partial<ToolContext>, images?: string[], own = false): Promise<TurnResult> {
    const { cfg, client, registry, scheduler, jobs, locks, metrics, repo, log } = this.deps;
    const wallStart = Date.now();
    const controller = new AbortController();
    this.controller = controller;
    this.lastSig = "";
    this.lastSigCount = 0;

    let steps = 0;
    let toolOps = 0;
    let cancelled = false;
    let truncated = false;
    let finalText = "";
    let error: string | undefined;
    let overflowRetries = 0, faults = 0, loads = 0;
    const waits = cfg.maxRetries ? this.deps.waits ?? [1000, 4000, 10_000] : [];
    let tried = false; // the model was asked to run what it changed
    let loops = 0;
    let shortened = false;

    /** Only between steps, when every call has its result. */
    const shorten = () => {
      const r = ctxMgr.maybeCompact(), n = (x: number) => x.toLocaleString("en-US");
      if (!r) return false;
      metrics.recordCompaction(r.tokensBefore, r.tokensAfter);
      this.ui.note(`The chat filled ${Math.round((r.tokensBefore / cfg.maxContextTokens) * 100)}% of the context, so older parts were shortened: ${n(r.tokensBefore)} → ${n(r.tokensAfter)} tokens${r.droppedTurns ? `, and the ${r.droppedTurns === 1 ? "oldest part" : `${r.droppedTurns} oldest parts`} left out` : ""}. Files can be read again when needed.`);
      this.ui.filled?.(r.tokensAfter);
      return true;
    };

    const root = ctxOverrides?.root ?? repo.current?.root ?? process.cwd();
    const edits = new EditLog(root);
    const toolCtx: ToolContext = {
      root,
      recordEdit: (abs, before, mode) => edits.record(abs, before, mode),
      cfg,
      jobs,
      locks,
      metrics,
      log,
      signal: controller.signal,
      approve: (command, reason) => this.ui.approve?.(command, reason, controller.signal) ?? Promise.resolve(false),
      mentioned: (url) => ctxMgr.all().some((m) => m.kind !== "assistant" && plainUrl(m.msg.content).includes(url)),
      markRepoDirty: () => repo.markDirty(),
      ...ctxOverrides,
    };
    if (this.proofsOf !== root) { this.proofs = new Proofs(); this.proofsOf = root; }
    const text = (f: string) => { try { return fs.readFileSync(safeResolve(root, f), "utf8"); } catch { return ""; } };
    const shown = new Shown();
    for (const m of ctxMgr.messages()) {
      const c = m.content as unknown;
      shown.add(typeof c === "string" ? c : Array.isArray(c) ? c.map((p: any) => p.text ?? "").join("\n") : "");
      for (const c of m.tool_calls ?? []) try { for (const v of Object.values(JSON.parse(c.function.arguments))) if (typeof v === "string") shown.add(v); } catch { /* cut off */ }
    }
    const gates = new Gates({
      shown, proofs: this.proofs, level: thorough(cfg), part: !!toolCtx.mayWrite, changes: () => edits.changes(), read: text,
      files: async () => ((await repo.refreshIfDirty()) ?? repo.current)?.files.map((f) => f.path.replaceAll("\\", "/")) ?? [],
      exists: (f) => { try { return fs.existsSync(safeResolve(root, f, { mustExist: false })); } catch { return false; } },
      run: async (args) => (await scheduler.execute([{ id: `again_${++toolOps}`, name: "run_shell", args: JSON.stringify(args), source: "native" }], toolCtx))[0]!.result,
      known: () => suggestVerify(root),
    });
    /** Times the finished work may still be looked at in a fresh chat, and the state in which it was looked at last. */
    let looks = !toolCtx.look ? 0 : thorough(cfg) === 3 && !own ? 2 : thorough(cfg) >= 2 ? 1 : 0, looked = "";
    /** The model says that it is done. What it is told if that is not so, or null. */
    const open = async (): Promise<string | null> => {
      const hold = await gates.finish();
      if (controller.signal.aborted) return null;
      if (hold) { this.ui.note(hold.said); return hold.told; }
      if (gates.open.length) this.ui.note(`Still open: ${gates.open.join(" ")}`);
      if (thorough(cfg) >= 2 && gates.untried && !tried && !own) { tried = true; return RUN_IT; }
      const changes = edits.changes(), state = fnv1a(JSON.stringify(changes.map((c) => [c.path, c.now])));
      if (!looks || state === looked || changes.reduce((n, c) => n + Math.abs((c.now ?? "").length - (c.before ?? "").length) + (c.now === c.before ? 0 : 20), 0) < 60) return null;
      looks--; looked = state;
      this.ui.note("Somebody looks at the work with fresh eyes: the same model, in a separate chat.");
      const before = ctxMgr.all().filter((m) => m.kind === "user").map((m) => m.msg.content).slice(0, -1).slice(-3);
      const found = await toolCtx.look!(briefFor(userText, own ? [] : before, changes, gates.state()), controller.signal);
      for (const c of edits.changes()) { // whoever looks must not change anything, and a command can
        const was = changes.find((w) => w.path === c.path);
        if (was && was.now !== null && was.now !== c.now) try { fs.writeFileSync(safeResolve(root, c.path), was.now); } catch { /* then it stays */ }
      }
      if (controller.signal.aborted) return null;
      log.event("agent.look", { found: typeof found === "string" ? found : found.length });
      if (typeof found === "string" || !found.length) { this.ui.note(typeof found === "string" ? found : "Nothing wrong was found."); return null; }
      this.ui.note(`Found ${found.length === 1 ? "one thing" : `${found.length} things`} to check:\n${found.map((f) => `• ${f.file}: ${f.problem}`).join("\n")}`);
      return findingsText(found);
    };

    try {
      const scan: RepoScan | null = (await repo.refreshIfDirty()) ?? repo.current;
      shorten(); // the chat may come from a model with a larger context
      if (scan) ctxMgr.describe(buildEnvMessage(cfg, scan));
      ctxMgr.addUser(userText, cfg.vision ? images : undefined);
      const attached = own ? null : attachment(toolCtx.root, userText); // `own`: tokencode wrote the text, not the user
      if (attached) ctxMgr.addNote(attached);
      const slips = own ? [] : typos(userText, repo.current?.mapText);
      if (slips.length) {
        ctxMgr.addNote(typoNote(slips));
        this.ui.note(`Read ${slips.map((t) => `"${t.typed}" as ${t.meant}`).join(", ")}.`);
      }

      const talk = !own && !images?.length && !attached && justTalk(userText);
      // An essay about something real is better with the facts looked up, so the high levels may search for it, and only that.
      const level = thorough(cfg), web = registry.get("search_web") !== undefined, facts = talk && level > 0 && web && !smallTalk(userText);
      if (talk) ctxMgr.addNote(facts ? LOOK_UP : TALK);
      else if (!own && level) ctxMgr.addNote(useTools(level, web));
      if (facts) toolCtx.only = WEB_TOOLS;

      const system = systemMessage(cfg, cfg.fallbackToolParse);
      if (ctxMgr.all().length === 0 || (ctxMgr.all()[0] as any)?.kind !== "system") {
        ctxMgr.setSystem(system);
      }

      let brief: number | undefined, act = false, circles = 0, asked = false, shows = 0;
      const quiet = own || (!talk && !asks(userText)); // the user wants the work, so what is written on the way is not a reply
      const seen = new Set<string>(); // every state a file had in this task: changing it back and forth is no progress
      let idle = 0, most = cfg.maxSteps * 10, last = false;
      for (let step = 1; ; step++) {
        if (controller.signal.aborted) {
          cancelled = true;
          break;
        }
        steps = step;
        ctxMgr.bumpStep();

        const ctxTokens = ctxMgr.tokens();
        metrics.recordContext(ctxTokens);

        let res, thought = false, text = "", live = ""; // all that was written in this step, and what of it stands there as the reply
        const around = new AbortController();
        const onContent = (d: string) => {
          this.ui.wrote?.();
          text += d;
          if (quiet) {
            this.ui.now?.("Planning the next step");
            if (text === d && thought) this.ui.reasoningDelta("\n\n");
            this.ui.reasoningDelta(d);
            if (circles < 2 && text.length % 200 < d.length && circling(text)) around.abort();
            return;
          }
          this.ui.now?.("Writing the reply");
          const at = text.indexOf("</think>", Math.max(0, text.length - d.length - 8));
          if (at < 0) { live += d; return this.ui.streamDelta(d); }
          this.ui.takeBack?.(live); // it was thinking after all
          this.ui.reasoningDelta(text.slice(0, at));
          live = text.slice(at + 8).trimStart();
          if (live) this.ui.streamDelta(live);
        };
        this.ui.now?.("Reading the conversation");
        try {
          res = await client.chat({
            messages: ctxMgr.messages(),
            tools: registry.toOpenAI(),
            noTools: last || (talk && !facts),
            must: last ? undefined : act ? "*" : step === 1 ? toolCtx.must : undefined,
            brief,
            signal: AbortSignal.any([controller.signal, around.signal]),
            sampling: loops ? LOOSER[loops - 1] : undefined,
            onContent,
            onReasoning: (d) => { thought = true; this.ui.wrote?.(); this.ui.now?.("Thinking"); this.ui.reasoningDelta(d); },
            onRead: (done, total, rate) => this.ui.now?.(`Reading the conversation, ${amount(done, total, rate)}`, done / total),
            onCall: (name, args) => { this.ui.wrote?.(); this.ui.now?.(writingCall(name, args)); },
          });
          act = false; faults = loads = 0;
        } catch (err: any) {
          const loading = err instanceof InferError && err.status === 503 && /loading/i.test(err.message) && loads < 100;
          if (!controller.signal.aborted && !around.signal.aborted && passing(err) && (loading || faults < waits.length)) {
            const why = err instanceof InferError && err.kind === "network" ? "it cannot be reached" : /socket|ECONN|terminated|closed/i.test(String(err?.message)) ? "it broke off" : String(err?.message ?? err).split("\n")[0]!.slice(0, 200);
            log.event("agent.again", { step, faults, loads, why });
            if (!loading) this.ui.note(`The engine did not finish its answer (${why}). Trying again, ${faults + 1} of ${waits.length}.`);
            this.ui.now?.(loading ? "Waiting for the model to load" : "Trying again after an error");
            this.ui.takeBack?.(live);
            this.ui.streamEnd({ ttftMs: null, tokensOut: 0, tokensPerSec: 0, finishReason: "error", contextTokens: ctxTokens, steps: step });
            await pause(loading ? 3000 : waits[faults]!, controller.signal);
            if (loading) loads++; else faults++;
            if (!controller.signal.aborted) await toolCtx.revive?.(controller.signal).catch((e) => log.event("agent.revive_failed", { why: String(e?.message ?? e) }));
            step -= 1;
            continue;
          }
          if (around.signal.aborted && !controller.signal.aborted) {
            log.event("agent.circling", { step, circles });
            circles += 1;
            act = true;
            this.ui.note("The model went in circles, so it was told to look or act instead.");
            this.ui.streamEnd({ ttftMs: null, tokensOut: 0, tokensPerSec: 0, finishReason: "loop", contextTokens: ctxTokens, steps: step });
            ctxMgr.addNote(ACT);
            step -= 1; // nothing of it enters the conversation
            continue;
          }
          if (err instanceof InferError && err.kind === "loop") {
            log.event("agent.loop", { step, loops });
            if (loops >= LOOSER.length) throw new Error("the model kept repeating itself, also with other settings. Start a new chat, describe the task in smaller parts, or use a larger variant of the model.");
            loops += 1;
            this.ui.warn(loops === 1 ? "The model got stuck repeating itself. tokencode stopped it and tries again with settings against repeating." : "Stuck again. Trying once more without thinking.");
            this.ui.streamEnd({ ttftMs: null, tokensOut: 0, tokensPerSec: 0, finishReason: "loop", contextTokens: ctxTokens, steps: step });
            step -= 1; // nothing of it enters the conversation
            continue;
          }
          // Context overflow (llama.cpp answers HTTP 400 when the prompt
          // exceeds the server window). Recover: force-compact — including
          // old complete step-groups of this turn — and retry once. If the
          // window still does not fit, fail honestly.
          const overflow =
            err instanceof InferError &&
            err.kind === "http" &&
            err.status === 400 &&
            /context|token|window|length/i.test(err.detail ?? err.message ?? "");
          if (!overflow || overflowRetries >= 2 || step === 1) throw err;
          overflowRetries += 1;
          const report = ctxMgr.maybeCompact({ force: true, allowCurrentTurnDrop: true });
          this.ui.warn(
            report
              ? `context overflow — force-compacted ${report.tokensBefore} → ${report.tokensAfter} tok, retrying`
              : "context overflow — nothing more to compact, cannot continue"
          );
          log.event("agent.context_overflow_retry", { step, attempt: overflowRetries, report: report ?? null });
          if (!report) throw err;
          step -= 1; // retry this step after compaction
          continue;
        }

        if (res.promptTokens) ctxMgr.measured(res.promptTokens, ctxTokens);
        if (last) res.toolCalls = []; // written as text all the same
        const { aside, reply } = parts(res.content), ends = res.toolCalls.length === 0, full = res.finishReason === "length";
        const unsaid: string | null = !ends || full || last ? null : !reply && (aside || res.reasoning) && !asked ? SAY : null;
        // Small models write a call into their reply as an example of it, and nothing runs.
        const shown = ends && !full && !last && !talk && shows < 2 && bareCalls(res.content, registry.toOpenAI().map((t) => t.function.name), true).length > 0;
        if (shown) { shows++; act = true; this.ui.note("The model only wrote down what it wants to do, so it was told to do it."); }
        const more: string | null = shown ? SHOWN : unsaid ?? (ends && !full && !last && !talk ? await open() : null);
        if (more) brief = undefined; // something is not right, so there is something to think about
        if (reply) finalText = reply;
        if (quiet && ends && !more) {
          this.ui.takeBack?.(text);
          if (aside) this.ui.reasoningDelta(aside);
          if (reply) this.ui.streamDelta(reply);
        } else if (!quiet && live && (!ends || more)) {
          this.ui.takeBack?.(live);
          this.ui.reasoningDelta(live);
        }
        const tps = res.genMs > 0 ? res.tokensOut / (res.genMs / 1000) : 0;
        this.ui.streamEnd({
          ttftMs: res.ttftMs,
          tokensOut: res.tokensOut,
          tokensPerSec: tps,
          finishReason: res.finishReason,
          contextTokens: res.promptTokens ?? ctxTokens,
          steps: step,
        });

        const cut: { told: string; kept: boolean; name: string }[] = [];
        res.toolCalls = res.toolCalls.map((c: ToolCall) => {
          const f = finishCall(c, (p) => { try { return fs.existsSync(safeResolve(toolCtx.root, p, { mustExist: false })); } catch { return true; } });
          if (!f) return c;
          cut.push({ told: f.told, kept: f.kept, name: c.name });
          return f.kept ? f.call : c; // the broken one is reported as such, and never sent (soundArgs)
        });
        const assistantMsg: ChatMessage = {
          role: "assistant",
          content: res.content,
          ...(res.reasoning ? { reasoning: res.reasoning } : {}),
          ...(res.toolCalls.length > 0
            ? {
                tool_calls: res.toolCalls.map((c: ToolCall) => ({
                  id: c.id,
                  type: "function" as const,
                  function: { name: c.name, arguments: c.args },
                })),
              }
            : {}),
        };
        ctxMgr.addAssistant(assistantMsg);

        if (ends) {
          if (full) {
            truncated = true;
            ctxMgr.addNote("the previous response hit the token limit and was cut off; continue where you left off");
          } else if (more) {
            asked ||= unsaid !== null;
            ctxMgr.addNote(more);
            continue;
          }
          break;
        }

        this.ui.flushNotes();
        const results = await scheduler.execute(res.toolCalls, toolCtx);
        toolOps += results.length;
        const args = results.map((r) => { try { return JSON.parse(r.call.args); } catch { return {}; } });
        const told = gates.after(results.map((r, i) => ({ name: r.call.name, args: args[i], result: r.result, cut: cut.some((c) => c.name === r.call.name && c.kept) })));
        const editAt = results.findLastIndex((r) => r.call.name === "edit_file" && r.result.ok);
        if (editAt >= 0) told[editAt] += await gates.users(results.map((r) => ({ name: r.call.name, result: r.result })));
        results.forEach((r, i) => {
          const job = r.call.name === "check_job" ? jobs.get(String(args[i]?.job_id ?? "")) : undefined;
          if (job && job.status !== "running") told[i] += gates.job(job.id, job.exitCode, (job.endedAt ?? Date.now()) - job.startedAt, r.result.output);
        });
        ctxMgr.addToolResults(results.map((r, i) => ({ call: r.call, result: told[i] ? { ...r.result, output: r.result.output + told[i] } : r.result })));
        const news = toolCtx.news?.();
        if (news) ctxMgr.addNote(news);

        for (const c of cut) {
          log.event("agent.cut_off", { name: c.name, kept: c.kept, finish: res.finishReason });
          this.ui.note(c.kept ? "The file was too long for one reply. What was written is saved, and the model goes on from there." : "The model's edit was cut off, so nothing was changed. It tries again in smaller parts.");
          ctxMgr.addNote(c.told);
        }
        const calm = results.every((r) => r.result.ok);
        brief = results.every((r) => r.call.name.startsWith("screen_")) ? (calm ? 200 : 600) // more when a step failed
          : routine(thorough(cfg), { begun: gates.begun, calm: calm && !news && !cut.length && told.every((t) => !t), proven: gates.proven });
        const screen = results.map((r) => r.result.meta?.screen).filter((s): s is string => typeof s === "string").at(-1);
        if (screen && cfg.vision) ctxMgr.addScreen(screen);
        for (const r of results) {
          const image = (r.result.meta as any)?.image as string | undefined;
          if (!image || !r.result.ok) continue;
          if (cfg.vision && !image.endsWith(".svg")) {
            const ext = image.split(".").pop()!.toLowerCase();
            const data = Buffer.from(await Bun.file(`${toolCtx.root}/${image}`).arrayBuffer()).toString("base64");
            ctxMgr.addNote(`image ${image}`, [`data:${IMAGE_TYPES[ext]};base64,${data}`]);
          }
        }

        const edited = results.some((r) => r.call.name === "edit_file" && r.result.ok);
        if (cfg.verify && edited && !controller.signal.aborted && !results.some((r) => r.call.name === "run_shell")) {
          const { ok, output } = await this.verify(toolCtx, ctxMgr);
          if (!controller.signal.aborted) gates.checked(cfg.verify, ok, output);
        }

        // Loop guard: identical tool-call batches repeated 3 times → stop honestly.
        // Volatile fields (job ids, wait hints) are excluded so a model that
        // merely bumps the job id across repeats is still detected.
        const sig = res.toolCalls.map((c) => `${c.name}:${fnv1a(canonArgs(c.args))}`).join(",");
        if (sig === this.lastSig) {
          this.lastSigCount += 1;
          if (this.lastSigCount >= 3) {
            last = truncated = true;
            ctxMgr.addNote(`the same tool calls were repeated 3 times. ${CLOSE}`);
            this.ui.note("The model repeated the same step three times, so it sums up.");
          }
        } else {
          this.lastSig = sig;
          this.lastSigCount = 1;
        }

        // A task may take as many steps as it needs while something comes of them.
        const fresh = results.filter((r) => r.result.ok && !r.result.meta?.unchanged && (MAKES.has(r.call.name) || r.call.name === "edit_file")).some((r) => {
          if (MAKES.has(r.call.name)) return true;
          let state = String((r.result.meta as any)?.path ?? "");
          try { state += `:${fnv1a(fs.readFileSync(safeResolve(toolCtx.root, state), "utf8"))}`; } catch { /* gone again */ }
          return !seen.has(state) && !!seen.add(state);
        });
        idle = fresh ? 0 : idle + 1;
        if (results.some((r) => r.call.name === "screen_do")) most = cfg.maxSteps * 3; // a model that clicks around lost should not do so for long
        if (!last && (idle >= cfg.maxSteps || step >= most)) {
          last = truncated = true;
          ctxMgr.addNote(idle >= cfg.maxSteps ? `${idle} steps have changed nothing new. ${CLOSE}` : `this task has taken ${step} steps. ${CLOSE}`);
          this.ui.note(idle >= cfg.maxSteps ? `Nothing new was changed in ${idle} steps, so the model sums up. Write "continue" to let it go on.` : `This task has taken ${step} steps, so the model sums up. Write "continue" to let it go on.`);
        }

        // Compaction at the safe point (all pairs complete).
        shorten();
      }
      shortened = shorten(); // now rather than when the next message waits for it
    } catch (err: any) {
      if (isAbortError(err) || (err instanceof InferError && err.kind === "aborted")) {
        cancelled = true;
        this.ui.note("run cancelled");
        if (steps > 0) ctxMgr.addNote("the run was cancelled by the user before completion");
      } else {
        const msg = err?.message ?? String(err);
        error = msg;
        this.ui.error(`inference error: ${msg}`);
        log.error("agent.inference_error", { msg, steps });
        if (steps > 0) ctxMgr.addNote(`inference error occurred: ${msg}`);
      }
    } finally {
      edits.settle();
      if (edits.size) this.edits = edits; // a task without edits keeps the previous undo
      this.controller = null;
      this.ui.flushNotes();
      const wallMs = Date.now() - wallStart;
      metrics.recordTurn(wallMs, steps, toolOps);
      log.event("turn.end", { wallMs, steps, toolOps, cancelled, truncated, error: error ?? null });
    }

    return { userText, steps, toolOps, cancelled, truncated, wallMs: Date.now() - wallStart, finalText, shortened, error };
  }
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
}

/** Strip volatile bookkeeping fields before hashing args for the loop guard. */
function canonArgs(args: string): string {
  try {
    const parsed = JSON.parse(args);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const { job_id, wait_ms, ...rest } = parsed as Record<string, unknown>;
      void job_id;
      void wait_ms;
      return JSON.stringify(rest);
    }
  } catch {
    /* unparseable args hash as-is */
  }
  return args;
}
