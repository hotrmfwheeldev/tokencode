import { expect, test } from "bun:test";
import os from "node:os";
import { startGui, WebUI } from "../src/gui";
import { JobManager } from "../src/jobs";
import { createLogger } from "../src/log";

test("gui lists background jobs (not foreground commands) and stops them", async () => {
  const jobs = new JobManager(createLogger(null, "t"), { maxJobs: 4, shell: "/bin/sh" });
  const bg = jobs.spawn("echo serving; sleep 30", os.tmpdir(), { source: "agent" });
  jobs.spawn("true", os.tmpdir(), { source: "shell" });
  const url = new URL(startGui(new WebUI(), { root: os.tmpdir(), port: 0, cfg: {}, jobs } as any));
  const headers = { "x-token": url.searchParams.get("t")! };
  const list = async () => (await (await fetch(`${url.origin}/jobs`, { headers })).json()) as any[];
  await Bun.sleep(200);
  const before = await list();
  expect(before.map((j) => j.id)).toEqual([bg.id]);
  expect(before[0].output).toContain("serving");
  await fetch(`${url.origin}/kill`, { method: "POST", headers, body: JSON.stringify({ id: bg.id }) });
  await Bun.sleep(500);
  expect((await list())[0].status).toBe("killed");
  jobs.disposeAll();
});
