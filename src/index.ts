#!/usr/bin/env bun
/**
 * tokencode — high-performance local coding agent engine.
 *
 * Entry point: wires configuration, services, UI and the agent loop.
 *
 * Usage:
 *   tokencode                       interactive session (default)
 *   tokencode -p "task"             one-shot print mode
 *   tokencode --root <dir>          operate on a different workspace
 *   tokencode --endpoint <url>      override inference endpoint
 *   tokencode --model <id>          override model id
 *   tokencode --config <file>       extra config file (merged last)
 *   tokencode --version | --help
 */
import fs from "node:fs";
import path from "node:path";
import { adoptOldFolders, loadConfig, DEFAULT_CONFIG } from "./config";
import { createLogger } from "./log";
import { Metrics } from "./metrics";
import { LockManager } from "./locks";
import { JobManager } from "./jobs";
import { ToolRegistry, CORE_TOOL_DEFS } from "./tools";
import { Scheduler } from "./scheduler";
import { RepoScanner } from "./repo";
import { ContextManager } from "./context";
import { InferenceClient, checkEndpointHealth } from "./inference/client";
import { Agent, type AgentUI } from "./agent";
import { buildEnvMessage, systemMessage } from "./prompt";
import { TerminalUI, PlainUI } from "./ui";
import { ScreenControl } from "./screen";
import { Web } from "./web";
import { Hub } from "./hub";
import { Updater, VERSION as NUMBER } from "./update";
import { startGui, WebUI } from "./gui";
import { currentEngine, detectContext, engines, listModels, selectModel } from "./engines";
import { findLlamaServer, findModels, lastModel, pickModel } from "./models";
import { stopServer } from "./launcher";
import { aside, forget, keep } from "./recall";
import { look, TOO_LONG, type Look } from "./review";
import { savedVerify } from "./speed";
import { projects } from "./chats";
import { inWindow, noModelsHelp, openBrowser, pickFolder } from "./app";
import { handleCommand } from "./commands";
import type { Config } from "./types";
import { fmtMs, fmtTokens } from "./util";

const VERSION = `tokencode ${NUMBER}`;

function parseArgs(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  const bareWords: string[] = [];
  const flagsWithValues = new Set(["--root", "--endpoint", "--model", "--config", "--port", "--engine", "--verify"]);
  let printMode = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-p" || a === "--print") {
      printMode = true; // prompt text = all remaining bare words
      continue;
    }
    if (flagsWithValues.has(a)) {
      out[a.replace(/^--?/, "")] = argv[++i] ?? "";
      continue;
    }
    if (a === "--version" || a === "-v") {
      out.version = true;
    } else if (a === "--help" || a === "-h") {
      out.help = true;
    } else if (a === "--app") {
      out.app = true;
      out.gui = true;
    } else if (a === "--gui") {
      out.gui = true;
    } else if (a === "--allow-risky") {
      out.allowRisky = true;
    } else if (a === "--quiet") {
      out.quiet = true;
    } else if (a === "--no-cache-prompt") {
      out.noCachePrompt = true;
    } else {
      bareWords.push(a);
    }
  }
  if (printMode) out.print = bareWords.join(" ").trim();
  else if (bareWords.length > 0) out.bare = bareWords.join(" ");
  return out;
}

const HELP_TEXT = `${VERSION} — a high-performance local coding agent engine (llama.cpp / OpenAI-compatible)

usage:
  bun run src/index.ts [flags]
  tokencode [flags]

flags:
  -p, --print <task>   run one task non-interactively and exit
  --gui [--port N]     browser interface with image preview (this machine only)
  --app                pick a folder, open the page in the browser, load an installed model
  --verify "<cmd>"     run this after the model edits files, e.g. "npm test"
  --allow-risky        run destructive commands without asking
  --root <dir>         workspace root (default: current directory)
  --endpoint <url>     chat-completions endpoint
  --engine <name>      llamacpp | strata | atomic | a name from "engines" in your config
  --model <id>         model id (default: ${DEFAULT_CONFIG.model})
  --config <file>      additional config file (merged last)
  --quiet              suppress banners in print mode
  --version            print version
  --help               this text

config files: ~/.config/tokencode/config.json, ./.tokencode.json (workspace root)
full help inside the session: /help`;

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.version) {
    process.stdout.write(VERSION + "\n");
    return 0;
  }
  if (args.help) {
    process.stdout.write(HELP_TEXT + "\n");
    return 0;
  }

  const updater = new Updater();
  if (args.app === true && (await updater.install(true))) {
    process.stdout.write("Installing the new version. tokencode opens again by itself.\n");
    return 0;
  }

  const rootArg = typeof args.root === "string" && args.root ? path.resolve(args.root) : args.app === true ? (projects()[0] ?? pickFolder()) : process.cwd();
  if (!fs.existsSync(rootArg) || !fs.statSync(rootArg).isDirectory()) {
    process.stderr.write(`tokencode: workspace root does not exist or is not a directory: ${rootArg}\n`);
    return 1;
  }

  // ---- config
  let overrides: Partial<Config> = {};
  if (typeof args.endpoint === "string" && args.endpoint) overrides.endpoint = args.endpoint;
  if (typeof args.model === "string" && args.model) overrides.model = args.model;
  if (args.noCachePrompt === true) overrides.sendCachePrompt = false;

  let extraFile: string | null = null;
  if (typeof args.config === "string" && args.config) extraFile = path.resolve(args.config);

  adoptOldFolders();
  const loaded = loadConfig(rootArg, overrides);
  if (extraFile) {
    try {
      const extra = JSON.parse(fs.readFileSync(extraFile, "utf8"));
      Object.assign(loaded.config, extra);
      loaded.sources.push(extraFile);
    } catch (err: any) {
      process.stderr.write(`tokencode: cannot read config file ${extraFile}: ${err?.message ?? err}\n`);
      return 1;
    }
  }
  const cfg = loaded.config;
  if (args.allowRisky === true) cfg.approval = "off";
  if (typeof args.verify === "string") cfg.verify = args.verify;
  else cfg.verify ||= savedVerify(rootArg);
  const wanted = typeof args.engine === "string" ? args.engine : cfg.engine;
  if (wanted) {
    try {
      const profile = typeof args.model === "string" ? args.model : cfg.model;
      const known = engines(cfg).find((e) => e.name === wanted)?.models?.[profile];
      await selectModel(cfg, wanted, typeof args.model === "string" || known ? profile : undefined, {
        status: (t) => process.stderr.write(`tokencode: ${t}\n`),
      });
    } catch (err: any) {
      process.stderr.write(`tokencode: ${err.message}\n`);
      return 1;
    }
  } else {
    await detectContext(cfg);
  }

  // ---- services
  const session = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const logDir = cfg.logDir ?? path.join(rootArg, ".tokencode", "logs");
  const log = createLogger(cfg.logDir === null ? null : logDir, session);
  const metrics = new Metrics();
  const locks = new LockManager();
  const onJobDone = (job: { source: string; status: string; id: string }, note: string) => {
    // Foreground shells already report through their tool result; don't echo twice.
    if (job.source === "shell") return;
    ui?.queueNote(note);
  };
  const jobs = new JobManager(log, { maxJobs: 32, shell: cfg.shell, onDone: onJobDone as any });
  const registry = new ToolRegistry(CORE_TOOL_DEFS);
  const repo = new RepoScanner(rootArg, log);
  const client = new InferenceClient(cfg, log, metrics);

  // Repository scan before the first turn (cheap; also powers the banner).
  const scan = await repo.scan();
  repo.setInitial(scan);

  // ---- UI
  const printMode = typeof args.print === "string";
  const gui = args.gui === true && !printMode ? new WebUI() : null;
  const ui = gui ?? (printMode ? new PlainUI(args.quiet === true) : new TerminalUI());

  const scheduler = new Scheduler(registry, locks, jobs, ui, metrics, log, cfg.toolConcurrency);
  const ctxMgr = new ContextManager(cfg, log);
  ctxMgr.setSystem(systemMessage(cfg, cfg.fallbackToolParse));
  ctxMgr.setEnv(buildEnvMessage(cfg, scan));
  const agentDeps = { cfg, client, registry, scheduler, jobs, locks, metrics, repo, log };
  const agent = new Agent(agentDeps, ui);
  /** Another agent with a chat of its own. */
  const hire: Look["hire"] = (own, workerUI) => {
    const mind = new ContextManager(own, log);
    mind.setSystem(systemMessage(own, own.fallbackToolParse));
    if (agentDeps.repo.current) mind.setEnv(buildEnvMessage(own, agentDeps.repo.current));
    return { agent: new Agent({ ...agentDeps, cfg: own, client: new InferenceClient(own, log, metrics), scheduler: new Scheduler(registry, locks, jobs, workerUI, metrics, log, own.toolConcurrency) }, workerUI), ctx: mind };
  };
  /** In the terminal: the finished work is looked at in a fresh chat. */
  const see = (brief: string, signal: AbortSignal) => {
    const at = (f: string) => path.join(rootArg, f);
    return aside("terminal", ctxMgr.tokens(), () => look({
      brief, cfg, signal, hire, exists: (f) => fs.existsSync(at(f)), read: (f) => { try { return fs.readFileSync(at(f), "utf8"); } catch { return ""; } },
      approve: (c, why) => (ui as AgentUI).approve?.(c, why, signal) ?? Promise.resolve(false), now: (t) => (ui as AgentUI).now?.(t),
    }), TOO_LONG).finally(() => forget("terminal"));
  };
  const screen = new ScreenControl(registry, cfg);
  const web = new Web(registry, (text) => ui.note(text));
  process.on("exit", () => screen.disable());

  if (printMode) {
    const task = (args.print as string).trim();
    if (!task) {
      process.stderr.write("tokencode: -p/--print requires a task string\n");
      return 1;
    }
    const result = await agent.runTurn(task, ctxMgr, { look: see });
    if (!result.finalText.endsWith("\n")) process.stdout.write("\n");
    if (result.error) return 2;
    return result.cancelled ? 130 : 0;
  }

  if (gui) {
    let autoload: { engine: string; model: string } | null = null;
    let notice: string | undefined;
    if (args.app === true && !wanted && !(await listModels(engines(cfg).find((e) => e.name === currentEngine(cfg))!))) {
      const last = lastModel();
      const saved = last && engines(cfg).find((e) => e.name === last.engine)?.models?.[last.model];
      const local = pickModel(findModels(cfg.modelDirs));
      if (saved) autoload = last;
      else if (local && findLlamaServer(cfg.llamaServer)) autoload = { engine: "local", model: local.name };
      else notice = local ? "Models were found but llama-server was not. Reinstall tokencode or set llamaServer in your config." : noModelsHelp;
    }
    // Point the running engine at another project folder.
    const openProject = async (root: string) => {
      const next = new RepoScanner(root, log);
      const found = await next.scan();
      next.setInitial(found);
      agentDeps.repo = next;
      cfg.verify = savedVerify(root);
      ctxMgr.setEnv(buildEnvMessage(cfg, found));
    };
    if (cfg.autoUpdate) {
      void updater.check();
      setInterval(() => void updater.check(), 6 * 3_600_000);
    }
    const url = startGui(gui, { registry, web, updater, quit: () => process.emit("SIGINT"), agent, ctx: ctxMgr, jobs, cfg, openProject, hire, root: rootArg, port: Number(args.port ?? 0), autoload, notice, screen, hub: new Hub(() => findLlamaServer(cfg.llamaServer)) });
    if (args.app === true && !inWindow) openBrowser(url);
    process.stdout.write(`tokencode is running at ${url}\nPress Ctrl+C to stop.\n`);
    let stopping = false;
    const stop = async () => {
      if (stopping) return process.exit(0);
      stopping = true;
      agent.cancel();
      jobs.disposeAll();
      // Save what the model has read of this chat, and let the engine end, or the next start finds it still there. The window waits 15 s.
      await Promise.race([keep(8000).then(stopServer), Bun.sleep(12_000)]);
      log.close();
      process.exit(0);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    if (inWindow) process.stdin.on("end", stop).on("error", stop).resume(); // the window closed
    await new Promise<never>(() => {});
  }

  // ------------------------------------------------------------ interactive
  const term = ui as TerminalUI;
  let quitting = false;

  const useColor = !process.env.NO_COLOR && !!process.stdout.isTTY;
  const dim = (s: string) => (useColor ? `\x1b[2m${s}\x1b[0m` : s);
  const bold = (s: string) => (useColor ? `\x1b[1m${s}\x1b[0m` : s);

  const banner = [
    `${bold("tokencode")} ${VERSION.replace("tokencode ", "v")} — local coding agent`,
    `${dim("model")}     ${cfg.model} @ ${cfg.endpoint}`,
    `${dim("workspace")} ${rootArg} (${scan.totalFiles} files, scanned in ${fmtMs(scan.scanMs)})`,
    `${dim("context")}   ${fmtTokens(cfg.maxContextTokens)} tok budget · tools: ${registry.names().join(" ")}`,
    `${dim("help")}      type /help — Ctrl+C cancels a run`,
  ];

  let processing = false;
  term.onInput = async (line: string) => {
    if (quitting) return;
    if (processing && !/^\/(cancel|jobs|kill|stats|help|config|quit|exit)\b/.test(line)) {
      term.warn("still working — /cancel to interrupt");
      return;
    }
    if (line.startsWith("/")) {
      await handleCommand(line, {
        ui: term,
        agent,
        ctx: ctxMgr,
        jobs,
        repo,
        screen,
        cfg,
        metrics,
        configSources: loaded.sources,
        quit: () => quit(),
      });
      term.prompt();
      return;
    }
    if (line === "") {
      term.prompt();
      return;
    }
    processing = true;
    term.setBusy(true);
    try {
      await agent.runTurn(line, ctxMgr, { look: see });
    } finally {
      processing = false;
      term.setBusy(false);
    }
  };

  term.onCancelAttempt = () => {
    if (agent.busy && processing) {
      if (term.handleCancel()) {
        agent.cancel();
        term.note("cancelling run…");
      } else {
        quit();
      }
    } else {
      quit();
    }
  };

  term.onEof = () => quit();

  function quit(): void {
    if (quitting) return;
    quitting = true;
    agent.cancel();
    jobs.disposeAll();
    log.event("session.exit");
    log.close();
    term.close();
    process.exit(0);
  }

  process.on("SIGINT", () => {
    // readline owns SIGINT in terminal mode; this covers non-tty runs.
    if (!term.handleCancel()) quit();
  });
  process.on("SIGTERM", () => quit());

  // Non-blocking endpoint health hint.
  void checkEndpointHealth(cfg.endpoint).then((h) => {
    if (!h.ok) {
      term.warn(`inference endpoint not reachable (${h.detail ?? "unknown error"}) — start llama-server or check the endpoint`);
    }
    term.banner(banner);
  });

  await new Promise<void>((resolve) => {
    const check = setInterval(() => {
      if (quitting) {
        clearInterval(check);
        resolve();
      }
    }, 200);
    (check as any).unref?.();
  });
  return 0;
}

process.on("exit", () => {
  /* final flush handled by services */
});

let code = 1;
try {
  code = await main();
} catch (err: any) {
  process.stderr.write(`tokencode: ${err?.message ?? err}\n`);
}
// A double-clicked window closes instantly: keep errors readable.
if (code !== 0 && process.argv.includes("--app") && !inWindow) prompt("Press Enter to close.");
process.exit(code);
