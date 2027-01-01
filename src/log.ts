/**
 * tokencode — structured JSONL session logger.
 *
 * Logs go to a file sink only; the terminal UI owns all user-facing output so
 * the console stays clean. Every engine event can be replayed from the log.
 */
import fs from "node:fs";
import path from "node:path";
import type { Logger } from "./types";
import { nowIso } from "./util";

class FileLogger implements Logger {
  private file: string | null;
  private failures = 0;

  constructor(dir: string | null, session: string) {
    this.file = null;
    if (dir) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        this.file = path.join(dir, `session-${session}.jsonl`);
        fs.appendFileSync(this.file, JSON.stringify({ t: nowIso(), event: "session.start" }) + "\n");
      } catch (err) {
        this.file = null;
        // Never let logging break the engine.
        try {
          fs.appendFileSync(path.join("/tmp", "tokencode-log-error.txt"), String(err) + "\n");
        } catch {
          /* ignore */
        }
      }
    }
  }

  private write(level: "event" | "error", name: string, data?: unknown) {
    if (!this.file) return;
    try {
      const line = JSON.stringify({ t: nowIso(), level, event: name, data: data ?? null });
      fs.appendFileSync(this.file, line + "\n");
      this.failures = 0;
    } catch {
      this.failures++;
      if (this.failures > 50) this.file = null; // stop trying after repeated failures
    }
  }

  event(name: string, data?: unknown): void {
    this.write("event", name, data);
  }

  error(name: string, data?: unknown): void {
    this.write("error", name, data);
  }

  close(): void {
    if (this.file) {
      try {
        fs.appendFileSync(this.file, JSON.stringify({ t: nowIso(), event: "session.end" }) + "\n");
      } catch {
        /* ignore */
      }
      this.file = null;
    }
  }
}

class NullLogger implements Logger {
  event(_name: string, _data?: unknown): void {}
  error(_name: string, _data?: unknown): void {}
  close(): void {}
}

export function createLogger(dir: string | null, session: string): Logger {
  if (!dir) return new NullLogger();
  return new FileLogger(dir, session);
}
