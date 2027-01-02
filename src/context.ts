/**
 * tokencode — context & conversation management with intelligent compaction.
 *
 * KV-cache strategy:
 *   [system prompt (static)] [env message (stable per repo state)] [history…]
 *   History is append-only between compactions. Compaction NEVER breaks a
 *   tool_call → tool_result pair: it shrinks the RESULT content in place
 *   (stub) and drops whole step-groups only when strictly necessary.
 */
import type {
  ChatMessage,
  CompactionReport,
  Config,
  Logger,
  MsgKind,
  StoredMessage,
} from "./types";
import { overviewChanges } from "./prompt";
import { estimateTokens, firstLine } from "./util";

const MSG_OVERHEAD_TOKENS = 4;

const SCREEN_NOTE = "the screen now";
const CHANGED = "The project changed since the overview at the start";

export class ContextManager {
  private msgs: StoredMessage[] = [];
  private turnCounter = 0;
  private stepCounter = 0;
  /** What the engine counted beyond the estimate: tool descriptions, and text that takes more tokens than usual. */
  private extra = 0;
  /** The project as it is now, and as far as this chat was told about it. */
  private latest: ChatMessage | null = null;
  private told = "";

  constructor(
    private cfg: Config,
    private log: Logger,
    private keepRecentSteps = 4
  ) {}

  /** The static system message (once, at index 0). */
  setSystem(msg: ChatMessage): void {
    if (this.msgs[0]?.kind === "system") this.msgs[0] = this.store(msg, "system");
    else this.msgs.unshift(this.store(msg, "system"));
  }

  /** Insert or replace the environment message (index after system). Everything behind it then has to be read again, so a chat that goes on gets `describe`. */
  setEnv(msg: ChatMessage): void {
    this.latest = msg;
    this.place(msg);
  }
  /** Tells the chat what changed in the project. The overview at the start stays, as the engine has read it and all that follows. */
  describe(msg: ChatMessage): void {
    if (!this.msgs.some((m) => m.kind === "env")) return this.setEnv(msg);
    const news = msg.content === this.told ? null : overviewChanges(this.told, msg.content);
    this.latest = msg;
    if (!news) return;
    this.told = msg.content;
    this.addNote(`${CHANGED}:\n${news}`);
  }
  private place(msg: ChatMessage): void {
    this.told = msg.content;
    const stored = this.store(msg, "env");
    if (this.msgs[1]?.kind === "env") this.msgs[1] = stored;
    else if (this.msgs[0]?.kind === "system") this.msgs.splice(1, 0, stored);
    else this.msgs.unshift(stored);
  }

  addUser(text: string, images?: string[]): void {
    this.turnCounter += 1;
    this.msgs.push(this.store({ role: "user", content: text, ...(images?.length ? { images } : {}) }, "user", { pinned: this.turnCounter === 1 }));
  }

  addNote(text: string, images?: string[]): void {
    // Notes ride on the current turn; the model reads them as user input.
    this.msgs.push(this.store({ role: "user", content: `[tokencode note] ${text}`, ...(images ? { images } : {}) }, "note"));
  }

  /**
   * Old pictures of the screen cost context and mislead, but everything behind one that is taken out has to be read again.
   * So one goes while little follows it, and the others stay until there are four.
   */
  addScreen(image: string): void {
    const old = this.msgs.filter((m) => m.kind === "note" && m.msg.images && m.msg.content.endsWith(SCREEN_NOTE)), after = old.length ? this.msgs.slice(this.msgs.indexOf(old.at(-1)!) + 1) : [];
    if (old.length > 3) this.dropScreens();
    else if (old.length && after.reduce((n, m) => n + estimateTokens(m.msg.content), 0) < 1500) old.at(-1)!.msg = { ...old.at(-1)!.msg, images: undefined };
    this.addNote(SCREEN_NOTE, [image]);
  }
  private dropScreens(): void {
    for (const m of this.msgs) if (m.kind === "note" && m.msg.images && m.msg.content.endsWith(SCREEN_NOTE)) m.msg = { ...m.msg, images: undefined };
  }

  addAssistant(msg: ChatMessage): void {
    this.msgs.push(this.store(msg, "assistant"));
  }

  addToolResults(results: Array<{ call: { id: string; name: string }; result: { ok: boolean; output: string } }>): void {
    for (const r of results) {
      let content = r.result.ok ? r.result.output : `ERROR: ${r.result.output}`;
      // Word for word what stands further up, such as a file that is read again or a test run that says the same: once is enough to read.
      if (content.length > 1200 && this.msgs.some((m) => m.kind === "tool" && m.msg.content === content))
        content = `Exactly the same as the earlier ${r.call.name} result further up that begins with "${content.split("\n", 1)[0]!.slice(0, 100)}". Nothing has changed since, so use that one. If it was shortened meanwhile, ask again.`;
      this.msgs.push(
        this.store({ role: "tool", tool_call_id: r.call.id, name: r.call.name, content }, "tool")
      );
    }
  }

  /** The conversation, and the overview it began with. The system message is rebuilt on load. */
  snapshot() {
    this.dropScreens(); // never saved to disk
    return { msgs: this.msgs.filter((m) => m.kind !== "system" && m.kind !== "env"), turn: this.turnCounter, step: this.stepCounter, env: this.msgs.find((m) => m.kind === "env")?.msg.content, told: this.told };
  }
  restore(data: { msgs: unknown[]; turn: number; step: number; env?: string; told?: string }): void {
    this.resetConversation();
    if (data.env) { this.place({ role: "system", content: data.env }); this.told = data.told ?? data.env; } // as the engine had read it
    this.msgs.push(...(data.msgs as StoredMessage[]));
    this.turnCounter = data.turn;
    this.stepCounter = data.step;
  }

  resetConversation(): void {
    // Keep system + env; drop everything else.
    this.msgs = this.msgs.filter((m) => m.kind === "system" || m.kind === "env");
    if (this.latest) this.place(this.latest);
    this.turnCounter = 0;
    this.stepCounter = 0;
    this.extra = 0;
  }

  /** Materialized message list for the API request. */
  messages(): ChatMessage[] {
    return this.msgs.map((m) => m.msg);
  }

  all(): readonly StoredMessage[] {
    return this.msgs;
  }

  tokens(): number {
    let total = 0;
    for (const m of this.msgs) {
      total += m.tokens + MSG_OVERHEAD_TOKENS;
      total += estimateTokens(m.msg.reasoning ?? "") + (m.msg.images?.length ?? 0) * 1200;
      if (m.msg.tool_calls) {
        for (const tc of m.msg.tool_calls) {
          total += estimateTokens(tc.function.name) + estimateTokens(tc.function.arguments) + 3;
        }
      }
    }
    return total;
  }

  /** The engine counted `real` tokens where `tokens()` said `estimate`. Some servers count only what was not read before, hence the limit. */
  measured(real: number, estimate: number): void {
    this.extra = Math.max(-estimate / 5, real - estimate);
  }
  /** How much of the context the next request fills. */
  filled(): number {
    return Math.round(this.tokens() + this.extra);
  }

  get currentTurn(): number {
    return this.turnCounter;
  }

  get currentStep(): number {
    return this.stepCounter;
  }

  bumpStep(): void {
    this.stepCounter += 1;
  }

  // ---------------------------------------------------------------- compaction

  /**
   * Compact when over budget. Two passes:
   *   1. Stub old tool results + truncate old assistant narration
   *   2. Drop whole oldest step-groups (never the pinned first user message,
   *      never the current turn)
   */
  maybeCompact(opts?: { force?: boolean; allowCurrentTurnDrop?: boolean }): CompactionReport | null {
    const maxCtx = this.cfg.maxContextTokens;
    const trigger = opts?.force ? -1 : Math.floor(maxCtx * this.cfg.compactTrigger);
    // All that is left is read again. In a long session at 128k (simulated, 2 million new tokens) going down to 55% of the context
    // meant reading 4.9 million tokens again, to 35% 1.7 million. A small context has nothing to give away.
    const target = Math.floor(maxCtx * (opts?.force ? 0.3 : maxCtx >= 49152 ? 0.35 : 0.55));
    const before = this.filled();
    if (before <= trigger) return null;

    const maxStep = this.stepCounter;
    const isRecent = (m: StoredMessage) =>
      m.pinned || m.kind === "system" || m.kind === "env" || m.step > maxStep - this.keepRecentSteps;

    let stubbed = 0;
    let truncatedAssistant = 0;

    // Pass 1: shrink old tool results in place (pairing preserved).
    for (const m of this.msgs) {
      if (!isRecent(m) && m.msg.content?.includes("<attached_files")) m.msg = { ...m.msg, content: "[tokencode note] attached files elided; read them again if needed" }, m.tokens = 20;
      if (!isRecent(m) && (m.msg.reasoning || m.msg.images)) m.msg = { ...m.msg, reasoning: undefined, images: undefined };
      if (m.kind === "tool" && !isRecent(m) && !m.compacted) {
        const name = m.msg.name ?? "tool";
        const chars = m.msg.content.length;
        const head = firstLine(m.msg.content, 110);
        m.msg = {
          ...m.msg,
          content: `[compacted] ${name} → ${chars} chars · ${head}`,
        };
        m.compacted = true;
        m.tokens = estimateTokens(m.msg.content);
        stubbed += 1;
      } else if (m.kind === "assistant" && !isRecent(m) && m.msg.content.length > 400 && !m.msg.tool_calls) {
        m.msg = { ...m.msg, content: m.msg.content.slice(0, 400) + "…" };
        m.tokens = estimateTokens(m.msg.content);
        truncatedAssistant += 1;
      }
    }

    let droppedTurns = 0;
    let after = this.filled();
    if (after > target) {
      // Pass 2: drop whole oldest step-groups (user/note + assistant + tools).
      // The current turn is protected in normal operation; a forced compact
      // (context overflow) may also shed old complete step-groups of the
      // current turn, keeping the most recent ones intact.
      const groups = this.groupByTurn();
      for (const g of groups) {
        if (after <= target) break;
        if (g.pinned) continue;
        if (g.turn >= this.turnCounter && !opts?.allowCurrentTurnDrop) continue;
        if (g.turn === this.turnCounter && opts?.allowCurrentTurnDrop) {
          // Only shed steps older than the recent window of this turn.
          const sheddable = g.messages.filter((m) => m.kind !== "user" && m.step > 0 && m.step <= maxStep - this.keepRecentSteps);
          if (sheddable.length === 0) continue;
          const firstIdx = this.msgs.indexOf(sheddable[0]);
          if (firstIdx === -1) continue;
          this.msgs.splice(firstIdx, sheddable.length);
          droppedTurns += 1;
          after = this.filled();
          continue;
        }
        const firstIdx = this.msgs.indexOf(g.messages[0]);
        if (firstIdx === -1) continue;
        this.msgs.splice(firstIdx, g.messages.length);
        droppedTurns += 1;
        after = this.filled();
      }
      if (droppedTurns > 0) {
        // Insert a tombstone note at the oldest surviving position.
        const insertAt = this.msgs.findIndex((m) => m.kind !== "system" && m.kind !== "env");
        const tomb = this.store(
          { role: "user", content: "[tokencode note] older conversation was dropped to fit the context window; the original task description is preserved above." },
          "note"
        );
        this.msgs.splice(insertAt === -1 ? this.msgs.length : insertAt, 0, tomb);
      }
    }

    if (this.filled() >= before) return null; // everything left is needed
    // All of it is read again now, so this is the time for a fresh overview.
    if (this.latest && this.msgs.some((m) => m.kind === "env")) {
      this.msgs = this.msgs.filter((m) => m.kind !== "note" || !m.msg.content.includes(CHANGED));
      this.place(this.latest);
    }
    const report: CompactionReport = {
      tokensBefore: before,
      tokensAfter: this.filled(),
      stubbedToolResults: stubbed,
      truncatedAssistant,
      droppedTurns,
    };
    this.log.event("context.compact", { ...report });
    return report;
  }

  /** Group messages into (turn, pinned) buckets for drop-pass 2. */
  private groupByTurn(): Array<{ turn: number; pinned: boolean; messages: StoredMessage[] }> {
    const groups: Array<{ turn: number; pinned: boolean; messages: StoredMessage[] }> = [];
    let current: { turn: number; pinned: boolean; messages: StoredMessage[] } | null = null;
    for (const m of this.msgs) {
      if (m.kind === "system" || m.kind === "env") continue;
      const startsGroup = m.kind === "user" || m.kind === "note" || current === null;
      if (startsGroup) {
        current = { turn: m.turn, pinned: !!m.pinned, messages: [m] };
        groups.push(current);
      } else {
        current!.messages.push(m);
      }
    }
    return groups;
  }

  private store(msg: ChatMessage, kind: MsgKind, opts?: { pinned?: boolean }): StoredMessage {
    return {
      msg,
      kind,
      turn: kind === "system" || kind === "env" ? 0 : this.turnCounter,
      step: kind === "assistant" || kind === "tool" ? this.stepCounter : 0,
      tokens: estimateTokens(msg.content),
      pinned: opts?.pinned,
    };
  }
}
