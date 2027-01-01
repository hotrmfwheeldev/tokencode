import { choices, chooseThinking, currentEngine, selectModel } from "./engines";
import { ABOUT, levelsOf, usualLevel, type Level } from "./thinking";
/**
 * tokencode — slash commands for the interactive session.
 */
import os from "node:os";
import type { Agent } from "./agent";
import type { Config } from "./types";
import type { ContextManager } from "./context";
import type { JobManager } from "./jobs";
import type { Metrics } from "./metrics";
import type { RepoScanner } from "./repo";
import type { ScreenControl } from "./screen";
import { fmtMs, fmtTokens } from "./util";

export interface CommandEnv {
  ui: { info(msg: string): void; warn(msg: string): void; error(msg: string): void; note(msg: string): void };
  agent: Agent;
  ctx: ContextManager;
  jobs: JobManager;
  repo: RepoScanner;
  screen: ScreenControl;
  cfg: Config;
  metrics: Metrics;
  configSources: string[];
  quit(): void;
}

const HELP = `commands:
  /help            show this help
  /engines         engines and their models
  /engine <name>   switch engine
  /model <id>      switch model
  /think <level>   how long the model thinks: off, very low, low, high, extra high, ultra
  /jobs            list background jobs
  /kill <id|all>   kill a background job (or all)
  /map             show the repository map + detected project info
  /undo            take back the last task's file edits
  /screen on|off   let the model see and control your desktop (Windows)
  /clear           clear the conversation (keeps repo map + system prompt)
  /config          show effective configuration
  /stats           performance statistics (ttft, tok/s, ops/min, memory)
  /cancel          cancel the current run
  /quit            exit tokencode (also: Ctrl+D)
shortcuts: Ctrl+C cancels the running turn, Ctrl+C again exits.`;

export async function handleCommand(line: string, env: CommandEnv): Promise<boolean> {
  const [cmd, ...rest] = line.split(/\s+/);
  const arg = rest.join(" ").trim();
  switch (cmd) {
    case "/help":
      env.ui.info(HELP);
      return true;
    case "/jobs": {
      const jobs = env.jobs.list();
      if (jobs.length === 0) {
        env.ui.info("no background jobs");
        return true;
      }
      for (const j of jobs) {
        const dur = (j.endedAt ?? Date.now()) - j.startedAt;
        env.ui.info(`${j.id.padEnd(5)} ${j.status.padEnd(8)} exit ${j.exitCode ?? "-"} · ${fmtMs(dur)} · ${j.command.slice(0, 90)}`);
      }
      return true;
    }
    case "/kill": {
      if (arg === "all") {
        let n = 0;
        for (const j of env.jobs.list()) if (j.status === "running") n += env.jobs.kill(j.id) ? 1 : 0;
        env.ui.info(n === 0 ? "no running jobs" : `sent SIGTERM to ${n} job(s)`);
        return true;
      }
      if (!arg) {
        env.ui.warn("usage: /kill <job_id|all>");
        return true;
      }
      env.ui.info(env.jobs.kill(arg) ? `kill signal sent to ${arg}` : `job ${arg} not found or not running`);
      return true;
    }
    case "/map": {
      const scan = env.repo.current ?? (await env.repo.scan());
      env.ui.info(`workspace ${scan.root} · ${scan.totalFiles} files · scanned in ${fmtMs(scan.scanMs)}${scan.truncated ? " (truncated)" : ""}`);
      env.ui.info(`languages: ${scan.languages.map((l) => `${l.lang}(${l.count})`).join(", ") || "?"}`);
      if (scan.managers.length) env.ui.info(`managers: ${scan.managers.join(", ")}`);
      if (scan.entries.length) env.ui.info(`entries: ${scan.entries.join(", ")}`);
      env.ui.info(scan.mapText);
      return true;
    }
    case "/clear": {
      env.ctx.resetConversation();
      env.ui.info("conversation cleared (system prompt + repo map kept)");
      return true;
    }
    case "/undo": {
      try {
        env.ui.info(env.agent.undo(env.ctx));
      } catch (err: any) {
        env.ui.warn(err.message);
      }
      return true;
    }
    case "/screen": {
      try {
        if (arg === "on") await env.screen.enable();
        else if (arg === "off") env.screen.disable();
        env.ui.info(env.screen.on ? "screen control is ON: move the mouse to take over, /screen off to stop" : "screen control is off");
      } catch (err: any) {
        env.ui.warn(err.message);
      }
      return true;
    }
    case "/config": {
      const { cfg, configSources } = env;
      const shown = { ...cfg, apiKey: cfg.apiKey ? "***set***" : "(none)" };
      env.ui.info(`sources: ${configSources.length ? configSources.join(", ") : "defaults only"}`);
      env.ui.info(JSON.stringify(shown, null, 2));
      return true;
    }
    case "/stats": {
      env.ui.info(env.metrics.format());
      const rss = process.memoryUsage().rss;
      env.ui.info(`ctx tokens (engine estimate): ${fmtTokens(env.ctx.tokens())} · rss: ${fmtTokens(rss)}B · bun ${process.version ?? ""} @ ${os.hostname()}`);
      return true;
    }
    case "/engines": {
      for (const e of await choices(env.cfg)) {
        const models = e.models;
        env.ui.info(`${e.name === currentEngine(env.cfg) ? "*" : " "} ${e.name.padEnd(10)} ${e.base}  ${models ? models.join(", ") || "no model loaded" : "not running"}`);
      }
      return true;
    }
    case "/engine":
    case "/model": {
      const arg = line.trim().slice(cmd.length).trim();
      if (!arg) {
        env.ui.info(`${currentEngine(env.cfg)}: ${env.cfg.model}. Use /engines, /engine <name> or /model <id>.`);
        return true;
      }
      try {
        const r = await selectModel(env.cfg, cmd === "/engine" ? arg : currentEngine(env.cfg), cmd === "/model" ? arg : undefined, { own: true, status: (t) => env.ui.info(t) });
        env.ui.info(`using ${r.model} on ${env.cfg.engine}, ${r.context} token context. The next request re-processes the prompt.`);
      } catch (err: any) {
        env.ui.warn(err.message);
      }
      return true;
    }
    case "/think": {
      const levels = levelsOf(env.cfg.thinks);
      if (!levels.length) env.ui.info("This model has no levels of thinking.");
      else if (!(levels as string[]).includes(arg)) env.ui.info(`Thinking: ${env.cfg.thinking ?? usualLevel(env.cfg.thinks!)}. Choose one of: ${levels.join(", ")}`);
      else { chooseThinking(env.cfg, arg as Level); env.ui.info(`Thinking: ${arg}. ${ABOUT[arg as Level]}.`); }
      return true;
    }
    case "/cancel": {
      if (env.agent.busy) {
        env.agent.cancel();
        env.ui.info("cancellation requested…");
      } else {
        env.ui.info("nothing to cancel");
      }
      return true;
    }
    case "/quit":
    case "/exit":
      env.quit();
      return true;
    default:
      env.ui.warn(`unknown command ${cmd} — try /help`);
      return true;
  }
}
