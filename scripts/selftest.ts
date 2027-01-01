/**
 * tokencode — end-to-end selftest: boots the real CLI in print mode against the
 * in-repo demo mock server and verifies the engine completed a multi-tool
 * task. Run: bun run scripts/selftest.ts
 */
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { spawn } from "node:child_process";

async function main(): Promise<number> {
  const projectRoot = path.resolve(import.meta.dir, "..");
  const tmpWorkspace = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tokencode-selftest-"));
  await fs.promises.mkdir(path.join(tmpWorkspace, "src"), { recursive: true });
  await fs.promises.writeFile(path.join(tmpWorkspace, "package.json"), JSON.stringify({ name: "selftest", version: "0.0.1" }));
  await fs.promises.writeFile(path.join(tmpWorkspace, "src", "index.ts"), "console.log('hello from selftest');\n");
  await fs.promises.writeFile(path.join(tmpWorkspace, "src", "util.ts"), "export const util = () => 'u';\n");

  // Start the demo mock server on a random-ish port.
  const port = 18000 + Math.floor(Math.random() * 2000);
  const mock = spawn("bun", ["run", path.join(projectRoot, "test", "mock-server.ts"), "--serve", "--port", String(port)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let mockOut = "";
  mock.stdout!.on("data", (d) => (mockOut += d));
  mock.stderr!.on("data", (d) => (mockOut += d));

  // Wait for the mock to listen.
  let up = false;
  for (let i = 0; i < 40 && !up; i++) {
    await new Promise((r) => setTimeout(r, 150));
    up = mockOut.includes(`http://localhost:${port}`);
  }
  if (!up) {
    console.error("selftest: mock server failed to start:\n" + mockOut);
    mock.kill();
    return 1;
  }

  // Run the real CLI in print mode against the mock.
  const cli = spawn(
    "bun",
    [
      "run",
      path.join(projectRoot, "src", "index.ts"),
      "-p",
      "introduce a feature module and verify it",
      "--root",
      tmpWorkspace,
      "--endpoint",
      `http://localhost:${port}/v1/chat/completions`,
    ],
    { stdio: ["ignore", "pipe", "pipe"], cwd: tmpWorkspace }
  );
  let out = "";
  let err = "";
  cli.stdout!.on("data", (d) => (out += d));
  cli.stderr!.on("data", (d) => (err += d));

  const code = await new Promise<number>((resolve) => {
    const timer = setTimeout(() => {
      cli.kill("SIGKILL");
      resolve(1);
    }, 30_000);
    cli.on("exit", (c) => {
      clearTimeout(timer);
      resolve(c ?? 1);
    });
  });

  mock.kill();

  console.log("---- CLI output ----");
  console.log(out.trim());
  if (err.trim()) {
    console.log("---- CLI stderr ----");
    console.log(err.trim());
  }

  const checks = [
    ["read tool ran", /read_file/.test(out)],
    ["edit tool ran", /edit_file/.test(out)],
    ["shell tool ran", /run_shell/.test(out) || /demo-build-ok/.test(out)],
    ["batch summary shown", /ops in/.test(out)],
    ["final summary present", /Done\./.test(out)],
    ["feature file created", fs.existsSync(path.join(tmpWorkspace, "src", "feature.ts"))],
    ["exit code 0", code === 0],
  ];
  let failed = 0;
  console.log("---- checks ----");
  for (const [name, ok] of checks) {
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
    if (!ok) failed++;
  }
  await fs.promises.rm(tmpWorkspace, { recursive: true, force: true });
  if (failed === 0) console.log("selftest: ALL PASS");
  return failed === 0 ? 0 : 1;
}

process.exit(await main());
