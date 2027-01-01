/**
 * tokencode — performance metrics.
 *
 * Tracks what actually matters for agent throughput: model round-trips, time
 * to first token, generation speed, tool operations, parallelism, context
 * size and compactions. Everything reported is measured, never estimated.
 */
import type { ToolMetrics } from "./types";
import { fmtMs, fmtTokens } from "./util";

interface ToolStat {
  n: number;
  errors: number;
  totalMs: number;
  maxMs: number;
}

export interface MetricsSnapshot {
  uptimeMs: number;
  requests: number;
  retries: number;
  ttftAvgMs: number | null;
  ttftMaxMs: number;
  genMsTotal: number;
  tokensOut: number;
  tokensPerSecAvg: number;
  promptTokensLast: number | null;
  toolOps: number;
  toolErrors: number;
  toolByOpsPerMin: number;
  batches: number;
  peakConcurrency: number;
  compactions: number;
  contextTokensLast: number | null;
  turns: number;
  turnAvgMs: number;
  rssBytes: number;
}

export class Metrics implements ToolMetrics {
  requests = 0;
  retries = 0;
  private ttft: number[] = [];
  private ttftMax = 0;
  private genMsTotal = 0;
  tokensOut = 0;
  promptTokensLast: number | null = null;
  toolOps = 0;
  toolErrors = 0;
  private toolStats = new Map<string, ToolStat>();
  batches = 0;
  peakConcurrency = 0;
  compactions = 0;
  contextTokensLast: number | null = null;
  turns = 0;
  turnMsTotal = 0;
  startedAt = Date.now();

  recordRequest(ttftMs: number | null, genMs: number, tokensOut: number, promptTokens: number | null, retries: number): void {
    this.requests += 1;
    this.retries += retries;
    if (ttftMs != null) {
      this.ttft.push(ttftMs);
      this.ttftMax = Math.max(this.ttftMax, ttftMs);
    }
    this.genMsTotal += genMs;
    this.tokensOut += tokensOut;
    if (promptTokens != null) this.promptTokensLast = promptTokens;
  }

  recordTool(name: string, ms: number, ok: boolean): void {
    this.toolOps += 1;
    if (!ok) this.toolErrors += 1;
    let st = this.toolStats.get(name);
    if (!st) {
      st = { n: 0, errors: 0, totalMs: 0, maxMs: 0 };
      this.toolStats.set(name, st);
    }
    st.n += 1;
    if (!ok) st.errors += 1;
    st.totalMs += ms;
    st.maxMs = Math.max(st.maxMs, ms);
  }

  recordBatch(peakConcurrent: number, _ops: number, _ms: number): void {
    this.batches += 1;
    this.peakConcurrency = Math.max(this.peakConcurrency, peakConcurrent);
  }

  recordCompaction(tokensBefore: number, tokensAfter: number): void {
    this.compactions += 1;
    this.contextTokensLast = tokensAfter;
  }

  recordContext(tokens: number): void {
    this.contextTokensLast = tokens;
  }

  recordTurn(ms: number, _steps: number, _toolOps: number): void {
    this.turns += 1;
    this.turnMsTotal += ms;
  }

  snapshot(): MetricsSnapshot {
    const avg = (arr: number[]) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
    const ttftAvg = avg(this.ttft);
    const tps = this.genMsTotal > 0 ? this.tokensOut / (this.genMsTotal / 1000) : 0;
    const wallMin = (Date.now() - this.startedAt) / 60_000;
    return {
      uptimeMs: Date.now() - this.startedAt,
      requests: this.requests,
      retries: this.retries,
      ttftAvgMs: ttftAvg,
      ttftMaxMs: this.ttftMax,
      genMsTotal: this.genMsTotal,
      tokensOut: this.tokensOut,
      tokensPerSecAvg: tps,
      promptTokensLast: this.promptTokensLast,
      toolOps: this.toolOps,
      toolErrors: this.toolErrors,
      toolByOpsPerMin: wallMin > 0 ? this.toolOps / wallMin : 0,
      batches: this.batches,
      peakConcurrency: this.peakConcurrency,
      compactions: this.compactions,
      contextTokensLast: this.contextTokensLast,
      turns: this.turns,
      turnAvgMs: this.turns > 0 ? this.turnMsTotal / this.turns : 0,
      rssBytes: process.memoryUsage().rss,
    };
  }

  /** Human-readable multi-line stats block (used by /stats and the bench). */
  format(): string {
    const s = this.snapshot();
    const lines: string[] = [];
    lines.push(`uptime        ${fmtMs(s.uptimeMs)}   rss ${fmtTokens(s.rssBytes)}B`);
    lines.push(`model requests ${s.requests}  (retries ${s.retries})`);
    const ttft = s.ttftAvgMs == null ? "n/a" : `${fmtMs(s.ttftAvgMs)} avg / ${fmtMs(s.ttftMaxMs)} max`;
    lines.push(`ttft          ${ttft}`);
    lines.push(`generation    ${fmtTokens(s.tokensOut)} tok · ${s.tokensPerSecAvg.toFixed(1)} tok/s avg`);
    lines.push(`context       ${s.contextTokensLast == null ? "n/a" : fmtTokens(s.contextTokensLast) + " tok (last request)"}`);
    lines.push(`tool ops      ${s.toolOps}  (errors ${s.toolErrors}) · ${s.toolByOpsPerMin.toFixed(1)} ops/min`);
    lines.push(`batches       ${s.batches} · peak concurrent ${s.peakConcurrency}`);
    lines.push(`compactions   ${s.compactions}`);
    lines.push(`turns         ${s.turns} · avg ${fmtMs(s.turnAvgMs)}`);
    if (this.toolStats.size > 0) {
      lines.push(`per tool:`);
      const sorted = [...this.toolStats.entries()].sort((a, b) => b[1].n - a[1].n);
      for (const [name, st] of sorted) {
        lines.push(`  ${name.padEnd(14)} ${String(st.n).padStart(4)} ops · ${st.errors} err · avg ${fmtMs(st.totalMs / st.n)} · max ${fmtMs(st.maxMs)}`);
      }
    }
    return lines.join("\n");
  }
}
