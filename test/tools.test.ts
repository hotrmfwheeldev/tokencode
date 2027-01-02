/**
 * tokencode tests — tool execution: read_file, search_code, run_shell, check_job.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, test, expect } from "bun:test";
import { makeEngine, rmTree, type EngineHandle } from "./helpers";
import { JobManager } from "../src/jobs";
import { LockManager } from "../src/locks";
import { Metrics } from "../src/metrics";
import { createLogger } from "../src/log";
import { loadConfig } from "../src/config";
import { searchCode, hasRipgrep } from "../src/tools/search";
import type { ToolContext } from "../src/types";

async function withEngine(fn: (h: EngineHandle) => Promise<void>) {
  const h = await makeEngine({ handler: () => [{ content: "ok" }] });
  try {
    await fn(h);
  } finally {
    h.jobs.disposeAll();
    h.closeMock();
    await rmTree(h.root);
  }
}

function ctxFor(h: EngineHandle, signal?: AbortSignal): ToolContext {
  return {
    root: h.root,
    cfg: h.cfg,
    jobs: h.jobs,
    locks: h.locks,
    metrics: h.metrics,
    log: { event() {}, error() {}, close() {} },
    signal: signal ?? new AbortController().signal,
    markRepoDirty: () => h.repo.markDirty(),
  };
}

describe("read_file", () => {
  test("reads a whole file as it is, without line numbers", async () => {
    await withEngine(async (h) => {
      const res = await h.registry.get("read_file")!.run({ path: "src/index.ts" }, ctxFor(h));
      expect(res.ok).toBe(true);
      expect(res.output).toContain("src/index.ts");
      expect(res.output).toContain("\nexport function main(): void {\n");
      expect(res.output).not.toContain(" | ");
    });
  });

  test("reads a line range with offset/limit", async () => {
    await withEngine(async (h) => {
      const res = await h.registry.get("read_file")!.run({ path: "src/index.ts", offset: 5, limit: 2 }, ctxFor(h));
      expect(res.ok).toBe(true);
      expect(res.output).toContain("5 | function greet(who: string): string {");
      expect(res.output).toContain("6 |   return `hello ${who}`;");
      expect(res.output).not.toContain("1 | export function main");
      expect(res.output).toContain("offset 7");
    });
  });

  test("reads multiple files in one call", async () => {
    await withEngine(async (h) => {
      const res = await h.registry.get("read_file")!.run({ paths: ["src/index.ts", "src/util.ts"] }, ctxFor(h));
      expect(res.ok).toBe(true);
      expect(res.output).toContain("read 2 files (2 ok)");
      expect(res.output).toContain("src/index.ts");
      expect(res.output).toContain("src/util.ts");
    });
  });

  test("a long file shows its beginning and where the rest is, and every line on request", async () => {
    await withEngine(async (h) => {
      const fs = await import("node:fs"), read = h.registry.get("read_file")!, ctx = ctxFor(h);
      const long = Array.from({ length: 900 }, (_, i) => (i % 90 === 0 ? `function part${i / 90}() {` : `  const value${i} = compute(${i}, "some text");`)).join("\n") + "\n";
      for (const f of ["long.js", "long2.js"]) fs.writeFileSync(`${h.root}/${f}`, long);
      const short = (await read.run({ path: "long.js" }, ctx)).output;
      expect(short.length).toBeLessThan(long.length / 4);
      expect(short).toContain("function part0() {\n  const value1 = compute(1,");
      const last = Number(short.match(/only lines 1-(\d+) are shown/)![1]);
      expect(short).toContain(`  const value${last - 1} = compute(`);
      expect(short).not.toContain(`  const value${last} = compute(`);
      expect(short).toContain(`[Lines ${last + 1}-900 are NOT shown. Declared there:`);
      expect(short).toContain("721| function part8() {");
      expect((await read.run({ path: "long.js", offset: 721, limit: 3 }, ctx)).output).toContain('722 |   const value721 = compute(721, "some text");');
      expect((await read.run({ path: "long.js", limit: 2000 }, ctx)).output).toContain(long.trimEnd()); // asked for, so all of it
      // several files: the small ones come whole
      for (let i = 0; i < 6; i++) fs.writeFileSync(`${h.root}/m${i}.js`, long.slice(0, 9_500));
      const many = (await read.run({ paths: ["long.js", "src/index.ts", ...Array.from({ length: 6 }, (_, i) => `m${i}.js`)] }, ctx)).output;
      expect(many).toContain("export function main(): void {");
      expect(many.split("only lines 1-")).toHaveLength(2);
    });
  });

  test("missing file gives a helpful error", async () => {
    await withEngine(async (h) => {
      const res = await h.registry.get("read_file")!.run({ path: "src/nope.ts" }, ctxFor(h));
      expect(res.ok).toBe(false);
      expect(res.output).toContain("file not found");
    });
  });

  test("refuses binary files", async () => {
    await withEngine(async (h) => {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(`${h.root}/blob.bin`, Buffer.from([0x41, 0x00, 0x42, 0x00, 0x43]));
      const res = await h.registry.get("read_file")!.run({ path: "blob.bin" }, ctxFor(h));
      expect(res.ok).toBe(false);
      expect(res.output).toContain("binary");
    });
  });
});

describe("search_code", () => {
  test("finds matches with ripgrep", async () => {
    await withEngine(async (h) => {
      const res = await searchCode({ pattern: "greet" }, ctxFor(h));
      expect(res.ok).toBe(true);
      expect(res.output).toContain("src/index.ts");
      expect(res.meta?.engine).toBe("rg");
    });
  });

  test("fixed-string search escapes regex", async () => {
    await withEngine(async (h) => {
      const res = await searchCode({ pattern: "hello ${who}", fixedString: true }, ctxFor(h));
      expect(res.ok).toBe(true);
      expect(res.output).toContain("return `hello ${who}`");
    });
  });

  test("fallback engine works when rg is unavailable", async () => {
    await withEngine(async (h) => {
      const res = await searchCode({ pattern: "function add", forceFallback: true, glob: "*.ts" }, ctxFor(h));
      expect(res.ok).toBe(true);
      expect(res.output).toContain("src/util.ts");
      expect(res.meta?.engine).toBe("fallback");
    });
  });

  test("fallback handles literal text, one file and {a,b} filters", async () => {
    await withEngine(async (h) => {
      const find = (o: object) => searchCode({ pattern: "function add", forceFallback: true, ...o }, ctxFor(h));
      expect((await find({ pattern: "hello ${who}", fixedString: true })).output).toContain("return `hello ${who}`");
      expect((await find({ path: "src/util.ts" })).output).toContain("src/util.ts:");
      expect((await find({ glob: "*.{js,ts}" })).output).toContain("src/util.ts");
      expect((await find({ glob: "src/**/*.{js,ts}" })).output).toContain("src/util.ts");
      expect((await find({ glob: "*.{js,t}" })).output).toStartWith("no matches with");
    });
  });

  test("no matches is a successful empty result", async () => {
    await withEngine(async (h) => {
      const res = await searchCode({ pattern: "definitely_not_present_xyz" }, ctxFor(h));
      expect(res.ok).toBe(true);
      expect(res.output).toContain("no matches");
    });
  });

  test("invalid regex reported clearly", async () => {
    await withEngine(async (h) => {
      const res = await searchCode({ pattern: "([unclosed", forceFallback: true }, ctxFor(h));
      expect(res.ok).toBe(false);
      expect(res.output).toContain("invalid regex");
    });
  });

  test("ripgrep is detected in this environment", () => {
    expect(hasRipgrep()).toBe(true);
  });
});

describe("run_shell", () => {
  test("the end of long output arrives, letters stay whole, and a program left running does not hold it up", async () => {
    await withEngine(async (h) => {
      fs.writeFileSync(path.join(h.root, "much.js"), `process.stdout.write("a" + "é".repeat(150000) + "\\nTHE END\\n");`);
      for (let i = 0; i < 6; i++) {
        const id = h.jobs.spawn("node much.js", h.root).id, { finished } = await h.jobs.wait(id, 20_000);
        expect([finished, h.jobs.text(id, "out") === `a${"é".repeat(150000)}\nTHE END\n`]).toEqual([true, true]);
      }
      const from = Date.now(), left = h.jobs.spawn("sleep 5 & echo started", h.root).id;
      await h.jobs.wait(left, 20_000);
      expect(h.jobs.text(left, "out")).toBe("started\n");
      expect(Date.now() - from).toBeLessThan(2500);
    });
  });
  test("a long test run on stderr is seen from start to end, with each failure", async () => {
    await withEngine(async (h) => {
      // as `bun test` prints it; before, 4,000 letters were left of it
      fs.writeFileSync(path.join(h.root, "run.js"), `for (let i = 0; i < 400; i++) console.error(i % 20 ? "(pass) fine " + i : "error: cause " + (i === 200 ? "ODD" : "same") + "\\n      at a (/p/a.ts:1:1) and more words to fill the line up to some length here\\n      at b (/p/b.ts:2:2) and more words to fill the line up to some length here\\n(fail) item " + i); process.exitCode = 1;`);
      const res = await h.registry.get("run_shell")!.run({ command: "node run.js # test" }, ctxFor(h));
      for (let i = 0; i < 400; i += 20) expect(res.output).toContain(`(fail) item ${i}\n`);
      expect(res.output).toContain("cause ODD");
      expect(res.output).toContain("[380 passing-test lines omitted]");
      expect(res.output.split("cause same").length).toBe(3);
    });
  });
  test("captures stdout and exit code", async () => {
    await withEngine(async (h) => {
      const res = await h.registry.get("run_shell")!.run({ command: "echo shell-ok && echo err-line >&2" }, ctxFor(h));
      expect(res.ok).toBe(true);
      expect(res.output).toContain("exit 0");
      expect(res.output).toContain("shell-ok");
      expect(res.output).toContain("err-line");
    });
  });

  test("nonzero exit marks result failed but still returns output", async () => {
    await withEngine(async (h) => {
      const res = await h.registry.get("run_shell")!.run({ command: "echo before-fail; exit 3" }, ctxFor(h));
      expect(res.ok).toBe(false);
      expect(res.output).toContain("exit 3");
      expect(res.output).toContain("before-fail");
    });
  });

  test("respects cwd inside the workspace", async () => {
    await withEngine(async (h) => {
      const res = await h.registry.get("run_shell")!.run({ command: "pwd", cwd: "src" }, ctxFor(h));
      expect(res.ok).toBe(true);
      expect(res.output).toContain("src");
    });
  });

  test("timeout kills the process and reports honestly", async () => {
    await withEngine(async (h) => {
      const res = await h.registry.get("run_shell")!.run({ command: "sleep 3", timeout_ms: 1000 }, ctxFor(h));
      expect(res.ok).toBe(false);
      expect(res.output).toContain("TIMEOUT");
    });
  });
});

describe("check_job", () => {
  test("lists jobs and waits for completion", async () => {
    await withEngine(async (h) => {
      const ctx = ctxFor(h);
      const start = await h.registry.get("run_shell")!.run({ command: "echo bg-done", background: true }, ctx);
      expect(start.ok).toBe(true);
      const jobId = (start.meta as any).jobId as string;

      const check = await h.registry.get("check_job")!.run({ job_id: jobId, wait_ms: 5000 }, ctx);
      expect(check.ok).toBe(true);
      expect(check.output).toContain("done");
      expect(check.output).toContain("bg-done");

      const list = await h.registry.get("check_job")!.run({}, ctx);
      expect(list.output).toContain(jobId);
    });
  });

  test("unknown job id is an error with known ids", async () => {
    await withEngine(async (h) => {
      const res = await h.registry.get("check_job")!.run({ job_id: "j999" }, ctxFor(h));
      expect(res.ok).toBe(false);
      expect(res.output).toContain("unknown job");
    });
  });
});

describe("job manager (direct)", () => {
  test("output cap keeps head and tail", async () => {
    const log = createLogger(null, "t");
    const jm = new JobManager(log, { outCap: 2000 });
    const view = jm.spawn("seq 1 20000", "/tmp", { source: "test" });
    const { job } = await jm.wait(view.id, 10_000);
    expect(job.status).toBe("done");
    const out = jm.tail(view.id, "out", 100_000);
    expect(out.length).toBeLessThan(60_000);
    expect(out).toContain("omitted");
    expect(out).toContain("20000"); // tail preserved
  });

  test("kill terminates a long-running process", async () => {
    const log = createLogger(null, "t");
    const jm = new JobManager(log, { outCap: 4000 });
    const view = jm.spawn("sleep 30", "/tmp", { source: "test" });
    const killed = jm.kill(view.id);
    expect(killed).toBe(true);
    const { job } = await jm.wait(view.id, 5000);
    expect(job.status).toBe("killed");
    jm.disposeAll();
  });
});

describe("lock manager (direct)", () => {
  test("serializes same key, parallels different keys", async () => {
    const lm = new LockManager();
    let concurrent = 0;
    let maxConcurrent = 0;
    const run = (key: string) =>
      lm.runExclusive(key, async () => {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await new Promise((r) => setTimeout(r, 40));
        concurrent--;
      });
    await Promise.all([run("a"), run("a"), run("b"), run("b")]);
    expect(maxConcurrent).toBe(2); // two keys in parallel, within-key serialized
  });

  test("50 mixed ops leave no deadlock and release chains", async () => {
    const lm = new LockManager();
    let sharedCounter = 0;
    const ops: Promise<unknown>[] = [];
    for (let i = 0; i < 50; i++) {
      if (i % 5 === 0) {
        // all 10 of these serialize on "shared" — counter must be exact
        ops.push(
          lm.runExclusive("shared", async () => {
            const v = sharedCounter;
            await new Promise((r) => setTimeout(r, 2));
            sharedCounter = v + 1;
          })
        );
      } else {
        // distinct keys legitimately run in parallel
        ops.push(
          lm.runExclusive(`k${i}`, async () => {
            await new Promise((r) => setTimeout(r, 1));
          })
        );
      }
    }
    await Promise.all(ops);
    expect(sharedCounter).toBe(10);
    expect(lm.activeKeys().length).toBe(0);
  });
});

describe("metrics", () => {
  test("records and formats stats", async () => {
    const m = new Metrics();
    m.recordRequest(120, 500, 42, 900, 1);
    m.recordTool("read_file", 12, true);
    m.recordTool("edit_file", 30, false);
    m.recordBatch(4, 3, 100);
    m.recordCompaction(2000, 1200);
    const s = m.snapshot();
    expect(s.requests).toBe(1);
    expect(s.retries).toBe(1);
    expect(s.toolOps).toBe(2);
    expect(s.toolErrors).toBe(1);
    expect(s.peakConcurrency).toBe(4);
    expect(s.compactions).toBe(1);
    expect(m.format()).toContain("ops/min");
  });
});
