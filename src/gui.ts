/** Local browser interface. Bound to 127.0.0.1, protected by a per-run token and a Host check. */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { doing, type Agent, type AgentUI } from "./agent";
import type { ContextManager } from "./context";
import type { JobManager } from "./jobs";
import type { ScreenControl } from "./screen";
import { chooseThinking, choices, currentEngine, rescan, selectModel, contextLimit as limitOf, localModel, localModels } from "./engines";
import { ABOUT, levelsOf, thinkingFields, usualLevel } from "./thinking";
import { install as installCuda, missing as cudaMissing, SIZE as CUDA_SIZE } from "./cuda";
import { bundledServer, cudaServer, doryCudaServer, doryServer, findLlamaServer, isDory, modelSettings, saveSettings, type LocalModel } from "./models";
import * as boost from "./boost";
import { load as usage } from "./hardware";
import { contextSize, LEAST, optimize, race, settled, suitsHelper, summary, helperTimed, tryHelper, upToDate, wantsTiming, weigh } from "./tune";
import * as helper from "./helper";
import * as dory from "./dory";
import { FEATURED, type Goal, type Hub } from "./hub";
import { active, stopServer } from "./launcher";
import { aside, forget, hasRead as wasRead, keep as keepRead, recall } from "./recall";
import { look, TOO_LONG, type Look } from "./review";
import { mediaTool, type Make } from "./tools/media";
import type { ToolRegistry } from "./tools";
import * as studio from "./studio";
import { addLauncher, copyRunning, launcherFor, launchers, pickLauncher, useFor } from "./launchers";
import { saveVerify, suggestVerify } from "./speed";
import { addProject, deleteChat, listChats, loadChat, newId, projects, saveChat } from "./chats";
import { chooseFolder } from "./app";
import { benchmark, keep, results, TASKS, type Progress } from "./bench";
import type { Updater } from "./update";
import { riskOf } from "./tools/risk";
import type { Config, TurnResult } from "./types";
import { justTalk } from "./talk";
import type { Web } from "./web";
import { IMAGE_TYPES, listProject } from "./tools/extra";
import { safeResolve } from "./util";
import { persist } from "./persistent";
import { broken, finishText, looseEnds, tieText, planFormat, planText, readPlan, work, type Team } from "./swarm";
import { RepoScanner } from "./repo";
import { Versions } from "./versions";
import { createLogger } from "./log";
import page from "./gui.html" with { type: "text" };

export class WebUI implements AgentUI {
  private clients = new Set<(data: string) => void>();
  private history: string[] = [];
  private approvals = new Map<number, (ok: boolean) => void>();
  private next = 0;
  private current = "";
  private told = 0;
  private verb = "";
  private later: ReturnType<typeof setTimeout> | null = null;
  /** the newest of each thing that is told, for a page that opens in the middle */
  private latest = new Map<string, string>();
  /** Not part of the chat, so it is not kept: a page that connects later gets only the latest. */
  now(text: string, part?: number): void {
    const line = JSON.stringify({ type: "now", text, ...(part === undefined ? {} : { part }) });
    if (line === this.current) return;
    this.current = line;
    const verb = text.split(" ", 2).join(" "), wait = verb === this.verb ? this.told + 150 - Date.now() : 0; // progress comes often
    this.verb = verb;
    if (this.later) clearTimeout(this.later);
    const tell = () => { this.later = null; this.told = Date.now(); for (const client of this.clients) client(this.current); };
    if (wait > 0) this.later = setTimeout(tell, wait); else tell();
  }

  send(type: string, data: object = {}): void {
    const line = JSON.stringify({ type, ...data });
    // Store streamed text as one entry, not thousands of fragments.
    const last = this.history.at(-1);
    const prefix = `{"type":"${type}","text":"`;
    if ((type === "text" || type === "thinking") && last?.startsWith(prefix)) {
      this.history[this.history.length - 1] = last.slice(0, -2) + line.slice(prefix.length);
    } else this.history.push(line);
    if (this.history.length > 3000) this.history.shift();
    for (const client of this.clients) client(line);
    if (type === "done") { this.now(""); this.latest.clear(); }
  }
  /** For the pages that are open now. Not part of the chat. */
  tell(type: string, data: object, as = ""): void {
    const line = JSON.stringify({ type, ...data });
    if (as) this.latest.set(as, line);
    for (const client of this.clients) client(line);
  }
  subscribe(client: (data: string) => void, hello?: string): () => void {
    for (const line of [...this.history, ...this.latest.values(), ...(hello ? [hello] : [])]) client(line);
    if (this.current) client(this.current);
    this.clients.add(client);
    return () => this.clients.delete(client);
  }
  reset(history: string[] = [], root?: string): void {
    this.history = [];
    this.send("reset");
    if (root) this.send("chat", { root }); // clears panels before the history refills them
    for (const line of history) {
      this.history.push(line);
      for (const client of this.clients) client(line);
    }
  }
  transcript(): string[] {
    return this.history.filter((l) => !l.startsWith('{"type":"reset"') && !l.startsWith('{"type":"chat"'));
  }
  answer(id: number, ok: boolean): void {
    this.approvals.get(id)?.(ok);
  }
  approve(command: string, reason: string, signal: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve(false);
      const id = ++this.next, before = this.current ? JSON.parse(this.current).text : "";
      this.now("Waiting for you: allow or deny the command");
      const done = (ok: boolean) => {
        this.approvals.delete(id);
        signal.removeEventListener("abort", deny);
        this.send("answered", { id, ok });
        this.now(ok ? before : "");
        resolve(ok);
      };
      const deny = () => done(false);
      signal.addEventListener("abort", deny, { once: true });
      this.approvals.set(id, done);
      this.send("approval", { id, command, reason });
    });
  }

  streamDelta(text: string) { this.send("text", { text }); }
  reasoningDelta(text: string) { this.send("thinking", { text }); }
  /** Text that turned out to be thinking, or the reply, is taken from where it stands. The agent then sends it again in its place. */
  takeBack(text: string) {
    const i = this.history.findLastIndex((l) => l.startsWith('{"type":"text"') || l.startsWith('{"type":"thinking"')), e = i < 0 ? null : JSON.parse(this.history[i]!);
    if (!text || !e?.text.endsWith(text)) return;
    e.text = e.text.slice(0, -text.length);
    if (e.text.trim()) this.history[i] = JSON.stringify(e); else this.history.splice(i, 1);
    this.tell("takeback", { text });
  }
  streamEnd(info: { tokensPerSec: number; ttftMs: number | null; contextTokens: number | null }) { this.send("stats", info); }
  filled(tokens: number) { this.send("filled", { tokens }); }
  image(path: string) { this.send("image", { path }); }
  note(text: string) { this.send("note", { text }); }
  queueNote(text: string) { this.send("note", { text }); }
  warn(text: string) { this.send("note", { text }); }
  error(text: string) { this.send("error", { text }); }
  flushNotes() {}
  batchStart(total: number) { this.send("batch", { total }); }
  batchEnd() {}
  toolStart(name: string, target: string) { this.now(doing(name, target)); this.send("tool", { name, target }); }
  toolEnd(name: string, target: string, ms: number, ok: boolean, brief: string) { this.send("toolend", { name, target, ms, ok, brief }); }
  detail(_id: string, result: { output: string; meta?: unknown }, target: string) {
    const meta = result.meta as { diff?: string; path?: string } | undefined;
    if (meta?.diff) this.send("diff", { path: meta.path, diff: meta.diff });
    this.send("output", { target, output: result.output.slice(0, 8000) });
  }
}

interface Deps { /** where the generators are added as a tool */ registry?: ToolRegistry; /** searches the internet */ web?: Web; /** another agent, for a swarm or to look at finished work */ hire?: Look["hire"]; /** how long persistent mode waits for an answer, in ms */ patience?: number; agent: Agent; ctx: ContextManager; jobs: JobManager; cfg: Config; root: string; port: number; openProject?: (root: string) => Promise<void>; autoload?: { engine: string; model: string } | null; notice?: string; screen?: ScreenControl; hub?: Hub; updater?: Updater; quit?: () => void }

export function startGui(ui: WebUI, d: Deps): string {
  const token = crypto.randomUUID().replaceAll("-", "");
  let running = false;
  /** set while persistent mode runs */
  let lasting: { stop: AbortController; wishes: string[] } | null = null;
  let chatId = newId();
  let title = "";
  try { d.root = addProject(d.root); } catch { /* unusual folder: chats still work */ }

  const save = () => {
    if (!title) return; // nothing was said yet
    try {
      saveChat({ id: chatId, root: d.root, title, updated: Date.now(), context: d.ctx.snapshot(), events: ui.transcript() });
    } catch (e: any) {
      ui.note(`Could not save this chat: ${e.message}`);
    }
  };
  /** Start a new chat in a project, or reopen a saved one. */
  const switchTo = async (root: string, id?: string) => {
    const chat = id ? loadChat(id) : null;
    if (id && !chat) throw new Error("that chat no longer exists");
    const target = chat?.root ?? root;
    if (!projects().includes(target)) throw new Error("unknown project folder");
    if (target !== d.root) {
      await d.openProject?.(target);
      d.root = target;
    }
    addProject(target);
    stopReading();
    await keepRead();
    d.ctx.resetConversation();
    if (chat) d.ctx.restore(chat.context as any);
    chatId = chat?.id ?? newId();
    title = chat?.title ?? "";
    last = chat?.events.map((l) => JSON.parse(l)).filter((e) => e.type === "made" && e.file.endsWith(".png")).at(-1)?.file ?? null;
    ui.reset(chat?.events, d.root);
    if (active()) void readAhead(); // only when a model is loaded that tokencode started
  };
  const goalOf = (g: unknown): Goal => (["accuracy", "speed", "context"].includes(String(g)) ? (g as Goal) : "balanced");
  const contextLimit = () => limitOf(d.cfg);
  let loading: AbortController | null = null;
  let ahead: AbortController | null = null;
  /** The model for pictures, video or 3D that is loaded, if one is. */
  const drawing = () => (away ? undefined : studio.loaded());
  /** The chat model that waits while something is made for it. It is still the one that is chosen. */
  let away: ReturnType<typeof active> = null;
  let last: string | null = null; // the picture made last in this chat
  /** Gives the model what it had read of this chat before, and lets it read the rest. */
  /** With places for several agents, a chat has no fixed one whose state could be saved. */
  const hasRead = (chat: string, tokens: number) => wasRead(chat, d.cfg.seats.on > 1 ? 0 : tokens);
  const readAhead = async () => {
    if (drawing()) return;
    ahead?.abort();
    const { signal } = (ahead = new AbortController()), chat = chatId, known = await recall(chat);
    if (signal.aborted) return;
    hasRead(chat, known);
    if (await d.agent.warm(d.ctx, signal)) hasRead(chat, d.ctx.tokens());
  };
  /** The loaded model, if its context can be chosen here: a file that runs with tokencode's own settings. */
  /** Why the button for a swarm is greyed out. */
  const alone = () => (drawing() ? "A swarm needs a chat model." : d.cfg.seats.can > 1 ? undefined : d.cfg.seats.why ?? "Load a model first.");
  const sizing = () => { const run = active(), m = run?.engine === "local" ? localModel(d.cfg, run.profile) : null; return m && !launcherFor(m.model.file) ? { model: m.model, server: settled(m.model, m.server)?.server ?? m.server } : null; };
  /** Loads the model again with this context. No size: tokencode works it out. */
  const resize = async (m: LocalModel, wish?: number) => {
    const old = modelSettings()[m.file]?.wish;
    for (const size of [wish, old]) {
      saveSettings(m.file, { wish: size });
      stopReading();
      await stopServer(); // or it counts as loaded already
      if ((await load("local", m.name)) !== false || wish === old) return;
      if (size === wish) ui.note("The model did not load with that context, so the size from before is used again.");
    }
  };
  /** Made for a chat model. It leaves the card meanwhile, and comes back with what it had read. */
  const produce: Make = async (kind, prompt, from, signal) => {
    const m = studio.MAKERS.find((x) => x.kind === kind)!, run = active(), chat = chatId, start = last;
    stopReading();
    away = run;
    try {
      let r: studio.Made, about: string;
      if (kind === "3D") {
        last = null; // "it" in a request from a model is not the picture from before
        r = await shape(m, prompt, from ? [from] : [], signal);
        about = `GLB, ${studio.about(r.file)}, y is up, about ${studio.sizeOf(r.file)} units (width x height x depth)`;
      } else {
        const w = studio.wish(prompt, m.kind, from ? studio.shapeOf(from) : undefined);
        ui.now(`Loading ${m.name}`);
        await studio.load(m, signal);
        r = await studio.make(m, prompt, w, from ? [from] : [], signal, (t, part) => ui.now(t, part), undefined, true);
        about = `${w.width}x${w.height}${kind === "video" ? `, ${w.seconds} s` : ""}`;
      }
      ui.send("made", { file: r.file, kind, text: prompt });
      last = kind === "picture" ? r.file : start;
      return { file: studio.made(r.file)!, about };
    } finally {
      studio.leave();
      await stopServer();
      if (run) { // also after Stop: the chat goes on with it
        ui.now(`Loading ${run.profile} again`);
        try { await selectModel(d.cfg, run.engine, run.profile); } finally { away = null; }
        hasRead(chat, await recall(chat));
      }
    }
  };
  /** The generators that are installed, as a tool. It stands before every chat, so it only changes when a model is loaded. */
  let offered = "";
  const offer = () => {
    const kinds = studio.MAKERS.filter((m) => studio.engine(m.kit) && studio.installed(m)).map((m) => m.kind), now = kinds.join();
    if (!d.registry || now === offered) return;
    d.registry.remove("make_media");
    if (kinds.length) d.registry.add(mediaTool(kinds, produce));
    offered = now;
  };
  offer();
  const stopReading = () => { ahead?.abort(); ahead = null; };
  let bench: Progress | null = null;
  let benchNote = "";
  let noQuick = false;
  const tried = new Set<string>();
  let reviving: Promise<void> | null = null;
  let teams = Date.now(); // numbers that no earlier swarm in this chat has
  /** Each model in turn, then back to the one that was in use. */
  const runBench = async (models: { engine: string; model: string }[]) => {
    const stop = (loading = new AbortController()), steps = TASKS.length + 1, run = active();
    const before = run ? { engine: run.engine, model: run.profile } : { engine: currentEngine(d.cfg), model: d.cfg.model };
    running = true;
    stopReading();
    benchNote = "";
    ui.send("busy");
    const total = models.length * steps;
    try {
      for (const [i, m] of models.entries()) {
        const at = (step: string, done = 0) => { bench = { model: m.model, step, done: i * steps + done, total }; };
        at("Loading the model");
        try {
          await selectModel(d.cfg, m.engine, m.model, { signal: stop.signal });
          keep(await benchmark(d.cfg, m, stop.signal, at));
        } catch (e: any) {
          if (stop.signal.aborted) throw e;
          keep({ ...m, at: Date.now(), context: 0, text: 0, code: 0, tasks: [], passed: 0, total: TASKS.length, ms: 0, error: String(e.message).slice(0, 300) });
        }
      }
    } catch (e: any) {
      benchNote = stop.signal.aborted ? "Stopped. Models that had finished are kept." : String(e.message);
    }
    bench = { model: before.model, step: "Loading the model you were using", done: total, total };
    loading = new AbortController();
    await selectModel(d.cfg, before.engine, before.model, { signal: loading.signal }).catch(() => {}); // it may not have been running
    bench = null;
    loading = null;
    running = false;
    ui.send("done");
  };
  /** On an NVIDIA card the llama.cpp made for it runs every model. It is fetched once, when the first model is loaded. */
  const quickEngine = async (name: string, signal: AbortSignal) => {
    const m = localModel(d.cfg, name);
    if (!m || noQuick || launcherFor(m.model.file)) return; // your own start file brings its own engine
    try {
      const own = isDory(m.model.file), usual = localModels(d.cfg)!.server;
      if (own && dory.missing(usual)) await dory.install(signal, (t) => ui.now(t));
      const size = own ? await dory.cudaSize(dory.serverFor(usual, m.model.file)) : (await cudaMissing(usual)) ? CUDA_SIZE : 0;
      if (size) {
        ui.note(`Downloading the engine made for NVIDIA cards (${Math.round(size / 1e6)} MB), once. ${own ? "It is then timed against the one you have, and the quicker is kept." : "It is much quicker."}`);
        await (own ? dory.installCuda : installCuda)(signal, (t) => ui.now(t));
        rescan(d.cfg);
      }
      const plain = doryServer(), quick = doryCudaServer();
      if (own && plain && quick && dory.serverFor(usual, m.model.file) === quick && !settled(m.model, quick)) {
        ui.now("Timing both engines for Dory");
        const t = await race(plain, quick, m.model, { signal, limit: contextLimit() }).catch((e) => { if (signal.aborted) throw e; return null; }), one = (n: number) => n.toFixed(1);
        if (t) ui.note(t.server === quick ? `The NVIDIA engine is used for Dory: ${one(t.after.fresh)} tokens/s for new text, ${one(t.before.fresh)} with the other.` : `Dory keeps the engine it had, which is the quicker here: ${one(t.before.fresh)} tokens/s for new text.`);
      }
      const fast = cudaServer();
      if (fast && !tried.has(m.model.file) && (await wantsTiming(fast, m.model))) {
        tried.add(m.model.file); // if this fails, not again until tokencode is restarted
        const settledHelper = helperTimed(m.model), rate = (n: number) => Math.round(n).toLocaleString("en-US");
        if (!settledHelper && !helper.ready()) ui.note(`Downloading a helper model for Qwen4 (${Math.round(helper.SIZE / 1e6)} MB), once. It guesses the next words and Qwen4 keeps only the right ones, so the answers stay as good. Both ways are then timed, and the quicker is kept.`);
        const file = settledHelper ? null : await helper.install(signal, (t) => ui.now(t)).catch((e) => { if (signal.aborted) throw e; ui.note(`Qwen4 runs without its helper model: ${e.message}`); return null; });
        if (file || settledHelper) {
          ui.now(settledHelper ? "Timing Qwen4 with settings that are new in this version, once" : "Timing Qwen4 with its helper model and other settings, once");
          const t = await tryHelper(fast, m.model, file, { signal, limit: contextLimit() }).catch((e) => { if (signal.aborted) throw e; return null; }), one = (n: number) => n.toFixed(1);
          if (t && !settledHelper) ui.note(t.args.includes("-md") ? `The helper model is used: ${one(t.after.fresh)} tokens/s for new text, ${one(t.before.fresh)} without it.` : `Qwen4 runs without the helper model, which was no help on this computer: ${one(t.before.fresh)} tokens/s for new text.`);
          if (t && settledHelper) ui.note(t.after.fresh > t.before.fresh * 1.03 || t.after.edit > t.before.edit * 1.03 ? `New settings are quicker. Tokens/s for new text: ${one(t.after.fresh)}, before ${one(t.before.fresh)}. For text that stands in the chat already: ${one(t.after.edit)}, before ${one(t.before.edit)}.` : t.after.long && t.before.long && t.after.long > t.before.long * 1.1 ? `Qwen4 reads more at once now. Writing stays at ${one(t.after.fresh)} tokens/s, ${one(t.before.fresh)} before.` : `The settings stay as they were, as the new ones were no quicker here: ${one(t.before.fresh)} tokens/s for new text.`);
          if (t?.after.long) ui.note(`Long texts are read at ${rate(t.after.long)} tokens/s${t.before.long && t.after.long > t.before.long * 1.1 ? `, ${rate(t.before.long)} before` : ""}.`);
        }
      } else if (!size && !own) return;
      ui.now(`Loading ${name}`);
    } catch (e: any) {
      if (signal.aborted) throw e;
      noQuick = true; // not again until tokencode is restarted
      ui.note(`The engine made for NVIDIA cards is not used: ${e.message}`);
    }
  };
  /** Find the quickest settings for these model files one after another, then load the first. */
  const tune = async (names: string[]) => {
    if (!names.some((n) => localModel(d.cfg, n))) return load("local", names[0]!);
    const stop = (loading = new AbortController());
    running = true;
    stopReading();
    ui.send("busy");
    const live = (text: string) => ui.send("tune", { text, live: true }), stopped = "Stopped. Models that had finished keep their new settings.";
    try {
      const picked = names.flatMap((n) => localModel(d.cfg, n) ?? []);
      if (picked.some((m) => isDory(m.model.file)) && dory.missing(localModels(d.cfg)?.server ?? null)) await dory.install(stop.signal, live);
      if (picked.some((m) => !isDory(m.model.file)) && (await cudaMissing(localModels(d.cfg)?.server ?? null))) {
        await installCuda(stop.signal, live);
        rescan(d.cfg);
      }
      const fast = cudaServer();
      for (const m of picked) if (fast && (await suitsHelper(fast, m.model))) { await helper.install(stop.signal, live).catch((e) => { if (stop.signal.aborted) throw e; }); break; } // without it, the other settings are still timed
      const own = picked.find((m) => isDory(m.model.file)) && localModel(d.cfg, picked.find((m) => isDory(m.model.file))!.model.name)!.server;
      if (own && (await dory.cudaSize(own))) await dory.installCuda(stop.signal, live);
    } catch (e: any) {
      ui.send("tune", { text: stop.signal.aborted ? stopped : `An engine could not be set up: ${e.message}` });
    }
    if (!stop.signal.aborted) { const t = await boost.auto(); if (t) ui.note(t); }
    for (const [i, name] of names.entries()) {
      const found = localModel(d.cfg, name);
      if (!found || stop.signal.aborted) continue;
      const plain = found.server === cudaServer() ? bundledServer() : found.server === doryCudaServer() ? doryServer() : null;
      const other = plain && fs.existsSync(plain) ? plain : null, cuda = other ? found.server : undefined; // the two are compared
      try {
        const t = await optimize(other ?? found.server, found.model, { cuda, signal: stop.signal, limit: contextLimit(), progress: (text) => live(names.length > 1 ? `Model ${i + 1} of ${names.length}. ${text}` : text) });
        ui.send("tune", { text: names.length > 1 ? `${name}: ${summary(t)}` : summary(t) });
      } catch (e: any) {
        ui.send("tune", { text: stop.signal.aborted ? stopped : `${name} could not be optimized: ${e.message}` });
      }
    }
    await load("local", names[0]!);
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: d.port,
    idleTimeout: 0,
    maxRequestBodySize: 24 * 1024 * 1024,
    async fetch(req) {
      const url = new URL(req.url);
      // Host check blocks DNS rebinding; the token blocks other pages and local users.
      if (!["127.0.0.1", "localhost"].includes(url.hostname)) return new Response("forbidden", { status: 403 });
      if (url.pathname === "/") {
        return new Response(page as unknown as string, {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "referrer-policy": "no-referrer",
            "content-security-policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: blob:",
          },
        });
      }
      if ((req.headers.get("x-token") ?? url.searchParams.get("t")) !== token) return new Response("forbidden", { status: 403 });

      if (url.pathname === "/events") {
        let off = () => {};
        return new Response(new ReadableStream({
          start(c) {
            const enc = new TextEncoder();
            off = ui.subscribe((line) => c.enqueue(enc.encode(`data: ${line}\n\n`)), JSON.stringify({ type: "hello", model: d.cfg.model, root: d.root, vision: d.cfg.vision, running, persistent: !!lasting }));
          },
          cancel() { off(); },
        }), { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
      }
      if (url.pathname === "/made") {
        const file = studio.made(url.searchParams.get("file") ?? "");
        return file ? new Response(Bun.file(file), { headers: { "x-content-type-options": "nosniff", "cache-control": "max-age=86400" } }) : new Response("That file is no longer there.", { status: 404 });
      }
      if (url.pathname === "/made/view") { // a 3D model, drawn from the side that is asked for
        const file = studio.made(url.searchParams.get("file") ?? ""), n = (k: string, usual: number, low: number, high: number) => Math.min(high, Math.max(low, Number(url.searchParams.get(k) ?? usual) || 0));
        if (!file?.endsWith(".glb")) return new Response("That file is no longer there.", { status: 404 });
        try { return new Response(new Uint8Array(studio.seen(file, n("turn", 30, -1e6, 1e6), n("tilt", 15, -89, 89), Math.round(n("size", 480, 64, 1024)), url.searchParams.get("fine") !== "0")), { headers: { "content-type": "image/png", "cache-control": "no-store" } }); }
        catch (e: any) { return new Response(e.message, { status: 422 }); }
      }
      if (url.pathname === "/files") return Response.json(listProject(d.root, "**/*", 1500));
      if (url.pathname === "/file") {
        try {
          const path = safeResolve(d.root, url.searchParams.get("path") ?? "", { mustExist: true });
          const type = IMAGE_TYPES[path.split(".").pop()!.toLowerCase()];
          const size = fs.statSync(path).size;
          if (size > (type ? 8_000_000 : 400_000)) return new Response("File is too large to preview.", { status: 413 });
          return new Response(Bun.file(path), {
            headers: {
              "content-type": type ?? "text/plain; charset=utf-8",
              "x-content-type-options": "nosniff",
              // An SVG opened directly must not run scripts with this origin.
              "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'",
            },
          });
        } catch {
          return new Response("Cannot open that file.", { status: 404 });
        }
      }
      if (url.pathname === "/engines") {
        const run = away ?? active();
        const own = d.hub ? studio.MAKERS.filter(studio.available) : [], here = own.filter(studio.installed), list = await choices(d.cfg);
        return Response.json({ web: d.web ? { on: d.web.on } : null, engine: run?.engine ?? (drawing() ? studio.STUDIO : currentEngine(d.cfg)), model: run?.profile ?? drawing()?.name ?? d.cfg.model, context: drawing() ? 0 : d.cfg.maxContextTokens, sized: !!sizing(), swarm: d.hire ? { can: drawing() ? 0 : d.cfg.seats.can, on: !drawing() && d.cfg.seats.on > 1, why: alone() } : null, think: drawing() || !d.cfg.thinks ? null : { level: d.cfg.thinking ?? usualLevel(d.cfg.thinks), levels: levelsOf(d.cfg.thinks).map((name) => ({ name, about: ABOUT[name] })) }, makes: drawing()?.kind,
          list: here.length ? [...list, { name: studio.STUDIO, base: "", models: here.map((m) => m.name), running: null }] : list,
          get: [...(await Promise.all(own.filter((m) => !here.includes(m)).map(async (m) => ({ label: `${{ picture: "Pictures", video: "Video", "3D": "3D models" }[m.kind]}: ${m.name}`, repo: studio.STUDIO, name: m.name, bytes: await studio.toFetch(m), runs: true })))), ...(d.hub?.ready() ? FEATURED.filter((f) => f.menu && !localModels(d.cfg)?.models.some((m) => m.name === f.file)).map((f) => ({ label: f.menu, repo: f.repos[0], name: f.file, bytes: f.bytes, runs: dory.runs(localModels(d.cfg)?.server ?? findLlamaServer(d.cfg.llamaServer), f.arch!) !== false })) : [])] });
      }
      if (url.pathname === "/verify" && req.method === "GET") return Response.json({ command: d.cfg.verify ?? "", suggestion: suggestVerify(d.root) });
      if (d.hub && url.pathname.startsWith("/hub/") && req.method === "GET") {
        try {
          const goal = goalOf(url.searchParams.get("goal"));
          if (url.pathname === "/hub/info") return Response.json({ machine: await d.hub.machine(), featured: FEATURED, server: d.hub.ready() });
          if (url.pathname === "/hub/progress") return Response.json(d.hub.progress);
          if (url.pathname === "/hub/search") return Response.json(await d.hub.search(url.searchParams.get("q") ?? ""));
          if (url.pathname === "/hub/plan") return Response.json(await d.hub.plan((url.searchParams.get("repos") ?? "").split(",").slice(0, 4), goal, contextLimit()));
        } catch (e: any) {
          return new Response(e.message, { status: 502 });
        }
      }
      if (url.pathname === "/bench" && req.method === "GET") {
        const list = bench ? [] : (await choices(d.cfg)).flatMap((e) => (e.models ?? []).map((model) => ({ engine: e.name, model })));
        return Response.json({ progress: bench, note: benchNote, busy: running && !bench, models: list, results: results(), tasks: TASKS.map((t) => t.name) });
      }
      if (url.pathname === "/optimize" && req.method === "GET") {
        const run = active(), m = run?.engine === "local" ? localModel(d.cfg, run.profile)?.model : null;
        const all = localModels(d.cfg);
        return Response.json(m && all ? { model: m.name, others: all.models.filter((x) => x.name !== m.name && !upToDate(x, dory.serverFor(all.server, x.file))).map((x) => x.name), download: isDory(m.file) ? await dory.cudaSize(dory.serverFor(all.server, m.file)) : (await cudaMissing(all.server)) ? CUDA_SIZE : 0, last: modelSettings()[m.file]?.speed ? summary(modelSettings()[m.file]!.speed!) : null } : null);
      }
      if (url.pathname === "/load") return Response.json(await usage());
      if (url.pathname === "/context" && req.method === "GET") {
        const m = sizing(), text = url.searchParams.get("size")?.trim() ?? "", size = contextSize(text);
        if (!m) return Response.json(null);
        const choice = await weigh(m.server, m.model, contextLimit(), size ?? undefined).catch(() => null);
        return Response.json(choice && { model: m.model.name, ...choice, ...(text && !size ? { verdict: { context: 0, fits: false, level: "bad", text: "Type a size such as 64k, 200000 or 1m." } } : {}) });
      }
      if (url.pathname === "/boost" && req.method === "GET") {
        if (!boost.available) return Response.json(null);
        if (url.searchParams.has("quick")) return Response.json({});
        try { return Response.json({ ...(await boost.scan()), ...boost.choice(), free: os.freemem(), total: os.totalmem() }); } catch (e: any) { return new Response(e.message, { status: 500 }); }
      }
      if (url.pathname === "/update" && req.method === "GET") return Response.json(d.updater?.state() ?? null);
      if (url.pathname === "/undo" && req.method === "GET") return Response.json(running ? null : d.agent.undoable());
      if (url.pathname === "/screen" && req.method === "GET") return Response.json({ available: d.screen?.available ?? false, on: d.screen?.on ?? false, vision: d.cfg.vision });
      if (url.pathname === "/chats") {
        const chats = listChats();
        return Response.json({ current: chatId, root: d.root, projects: projects().map((root) => ({ root, chats: chats.filter((c) => c.root === root) })) });
      }
      if (url.pathname === "/jobs") {
        return Response.json(d.jobs.list().filter((j) => j.source !== "shell").map((j) => ({ id: j.id, command: j.command, status: j.status, output: d.jobs.tail(j.id, "both", 2000) })));
      }
      if (req.method !== "POST") return new Response("not found", { status: 404 });
      const body = (await req.json().catch(() => null)) as any;
      if (!body) return new Response("bad request", { status: 400 });
      if (url.pathname === "/approve") ui.answer(Number(body.id), body.ok === true);
      else if (url.pathname === "/cancel") {
        lasting?.stop.abort();
        loading?.abort();
        d.agent.cancel();
      }
      else if (url.pathname === "/verify") {
        const command = String(body.command ?? "").trim();
        if (riskOf(command)) return new Response("That looks destructive; it will not be run automatically.", { status: 400 });
        d.cfg.verify = command;
        saveVerify(d.root, command);
      }
      else if (d.hub && url.pathname === "/hub/cancel") d.hub.cancel();
      else if (d.hub && url.pathname === "/hub/download") {
        if (d.hub.busy) return new Response("Another download is running.", { status: 409 });
        const own = body.repo === studio.STUDIO ? studio.maker(String(body.name)) : undefined;
        if (own) {
          void d.hub.other(own.name, (p, signal) => studio.install(own, p, signal)).then(() => (running ? ui.note(`${own.name} is ready. Choose it in the model menu.`) : void load(studio.STUDIO, own.name))).catch(() => {}); // the page shows the reason
          return Response.json({ ok: true });
        }
        void d.hub.install(String(body.repo), String(body.name), goalOf(body.goal), contextLimit()).then(async (m) => {
          rescan(d.cfg);
          if (running) ui.note(`${m.name} is ready. Choose it in the model menu.`);
          else if (m.engine) await load(m.engine, m.name);
          else await tune([m.name]);
        }).catch(() => {}); // the browser shows the reason from its progress
      }
      else if (url.pathname === "/web") {
        if (running) return new Response("Wait for the current task to finish.", { status: 409 });
        d.web?.set(body.on === true);
      }
      else if (url.pathname === "/screen") {
        if (body.on !== true) {
          if (d.screen?.on && running) d.agent.cancel();
          d.screen?.disable();
        } else {
          if (running) return new Response("Wait for the current task to finish.", { status: 409 });
          running = true;
          try {
            await d.screen!.enable();
          } catch (e: any) {
            return new Response(e.message, { status: 400 });
          } finally {
            running = false;
          }
        }
        ui.send("screen", { on: d.screen?.on ?? false });
      }
      else if (url.pathname === "/undo") {
        if (running) return new Response("Wait for the current task to finish, or press Stop.", { status: 409 });
        try {
          ui.note(d.agent.undo(d.ctx, String(body.id)));
        } catch (e: any) {
          return new Response(e.message, { status: 409 });
        }
        ui.send("done");
        save();
      }
      else if (url.pathname === "/boost") {
        if (!boost.available) return new Response("This works on Windows only.", { status: 400 });
        if (running) return new Response("Wait for the current task to finish.", { status: 409 });
        const names = (Array.isArray(body.names) ? body.names : []).map(String).slice(0, 200);
        boost.choose({ auto: body.auto === true, names });
        try { ui.note((await boost.close(names)) || "Nothing was closed."); } catch (e: any) { return new Response(e.message, { status: 500 }); }
      }
      else if (url.pathname === "/bench") {
        if (running) return new Response("Wait for the current task to finish.", { status: 409 });
        const known = await choices(d.cfg), asked = Array.isArray(body.models) ? body.models : [];
        const models = known.flatMap((e) => (e.models ?? []).filter((m) => asked.some((a: any) => a?.engine === e.name && a?.model === m)).map((model) => ({ engine: e.name, model })));
        if (!models.length) return new Response("Choose at least one model.", { status: 400 });
        if (running) return new Response("Wait for the current task to finish.", { status: 409 }); // listing models took a moment
        void runBench(models);
      }
      else if (url.pathname === "/update/check") {
        if (!d.updater?.active) return new Response("Updates work in the installed Windows program.", { status: 400 });
        void d.updater.check(); // the page follows it through GET /update
      }
      else if (url.pathname === "/update") {
        if (running || d.hub?.busy) return new Response("Wait for the current task or download to finish.", { status: 409 });
        if (!(await d.updater?.install())) return new Response("The update is not ready. Try again later.", { status: 409 });
        setTimeout(() => d.quit?.(), 300); // after this reply
      }
      else if (url.pathname === "/kill") d.jobs.kill(String(body.id));
      else if (url.pathname === "/optimize") {
        if (running) return new Response("Wait for the current task to finish.", { status: 409 });
        const run = active();
        if (run?.engine !== "local") return new Response("Load a model file first.", { status: 400 });
        const all = body.all === true ? localModels(d.cfg) : null;
        void tune([run.profile, ...(all?.models ?? []).filter((m) => m.name !== run.profile && !upToDate(m, dory.serverFor(all!.server, m.file))).map((m) => m.name)]);
      }
      else if (url.pathname === "/model") {
        if (running) return new Response("Wait for the current task to finish.", { status: 409 });
        // Only names from your config are accepted here, never a URL or command from the page.
        await load(String(body.engine), String(body.model ?? ""));
      }
      else if (url.pathname === "/thinking") {
        if (!(levelsOf(d.cfg.thinks) as string[]).includes(body.level)) return new Response("This model does not have that level of thinking.", { status: 400 });
        chooseThinking(d.cfg, body.level);
      }
      else if (url.pathname === "/swarm") {
        if (running) return new Response("Wait for the current task to finish.", { status: 409 });
        const m = sizing();
        if (!m || d.cfg.seats.can < 2) return new Response(alone() ?? "Load a model first.", { status: 400 });
        saveSettings(m.model.file, { swarm: body.on === true });
        stopReading();
        await stopServer(); // it is started with room for more agents, or for one
        await load("local", m.model.name);
      }
      else if (url.pathname === "/context") {
        if (running) return new Response("Wait for the current task to finish.", { status: 409 });
        const m = sizing(), text = String(body.size ?? "").trim(), size = contextSize(text);
        if (!m) return new Response("Load a model file first.", { status: 400 });
        if (text && (!size || size < LEAST)) return new Response(`The context has to be at least ${LEAST / 1024}k.`, { status: 400 });
        await resize(m.model, size ?? undefined);
      }
      else if (url.pathname === "/launcher/copy") {
        try {
          const run = active(), l = copyRunning(run ? Number(new URL(run.base).port) : undefined);
          return Response.json({ ok: true, engine: l.name, model: l.label });
        } catch (e: any) { return new Response(e.message, { status: 400 }); }
      }
      else if (url.pathname === "/launcher/add") {
        try {
          const file = String(body.path ?? "").trim() || pickLauncher();
          if (!file) return Response.json({ ok: false });
          const l = addLauncher(file);
          return Response.json({ ok: true, engine: l.name, model: l.label });
        } catch (e: any) { return new Response(e.message, { status: 400 }); }
      }
      else if (url.pathname === "/made/show") {
        const file = studio.made(String(body.file));
        if (!file) return new Response("That file is no longer there.", { status: 404 });
        studio.show(file);
      }
      else if (url.pathname === "/launcher/off") {
        const m = localModel(d.cfg, String(body.model))?.model;
        if (m) useFor(m.file, null);
      }
      else if (["/chat/new", "/chat/open", "/chat/delete", "/project/add"].includes(url.pathname)) {
        const add = url.pathname === "/project/add";
        let folder = add ? String(body.path ?? "").trim() : "";
        if (add && !folder) {
          if (process.platform !== "win32") return new Response("Type a folder path.", { status: 400 });
          try { folder = await chooseFolder(); } catch (e: any) { return new Response(e.message, { status: 400 }); }
          if (!folder) return Response.json({ ok: true }); // closed without a choice
        }
        if (running && add) {
          try { ui.note(`${path.basename(addProject(folder, true))} was added to your projects. It can be opened once this task is done.`); } catch (e: any) { return new Response(e.message, { status: 400 }); }
          return Response.json({ ok: true });
        }
        if (running) return new Response("Wait for the current task to finish, or press Stop.", { status: 409 });
        running = true; // nothing may start while the project changes
        try {
          if (add) await switchTo(addProject(folder));
          else if (url.pathname === "/chat/delete") {
            deleteChat(String(body.id));
            forget(String(body.id));
            if (body.id === chatId) await switchTo(d.root);
          } else await switchTo(String(body.root ?? d.root), url.pathname === "/chat/open" ? String(body.id) : undefined);
        } catch (e: any) {
          return new Response(e.message, { status: 400 });
        } finally {
          running = false;
        }
      } else if (url.pathname === "/send") {
        const text = String(body.text ?? "").trim();
        const images = (Array.isArray(body.images) ? body.images : []).filter((s: unknown) => typeof s === "string" && /^data:image\/(png|jpeg|gif|webp);base64,/.test(s)).slice(0, 4);
        if (!text) return new Response("empty", { status: 400 });
        if (lasting && !lasting.stop.signal.aborted) {
          lasting.wishes.push(text);
          ui.send("user", { text, images: [] });
          ui.note("This comes first in the next round.");
          return Response.json({ ok: true });
        }
        if (running) return new Response("busy", { status: 409 });
        running = true;
        stopReading();
        title ||= text.replace(/\s+/g, " ").slice(0, 60);
        ui.send("user", { text, images });
        const m = drawing();
        if (m) { void draw(m, text, images); return Response.json({ ok: true }); }
        if (images.length && !d.cfg.vision) ui.note("The model server has no vision support, so the image is shown here but not sent. Start llama-server with --mmproj.");
        if (body.persistent === true) { void last24(text, images); return Response.json({ ok: true }); }
        const chat = chatId;
        let shortened = false;
        hasRead(chat, 0);
        void task(text, text, images)
          .then((r) => { shortened = r.shortened; })
          .catch((e) => ui.error(String(e?.message ?? e)))
          .finally(() => { hasRead(chat, d.ctx.tokens()); running = false; ui.send("done"); save(); if (shortened) void readAhead(); });
      } else if (url.pathname === "/version") {
        if (running) return new Response("Press Stop first. Files cannot go back while the model works on them.", { status: 409 });
        try { await goBack(String(body.id)); save(); } catch (e: any) { return new Response(e.message, { status: 404 }); }
      } else return new Response("not found", { status: 404 });
      return Response.json({ ok: true });
    },
  });
  if (d.notice) ui.note(d.notice);
  if (d.autoload) void load(d.autoload.engine, d.autoload.model);
  return `http://127.0.0.1:${server.port}/?t=${token}`;

  /** For a task that goes on afterwards: starts the engine again if it ended. All agents of a swarm wait for the same start. */
  function restart(engine: string, model: string, signal: AbortSignal): Promise<void> {
    if (active()) return reviving ?? Promise.resolve();
    return (reviving ??= (async () => {
      ui.note("The engine stopped. Starting it again.");
      await selectModel(d.cfg, engine, model || undefined, { own: true, signal, status: () => {} });
      ui.note("The engine runs again.");
    })().finally(() => { reviving = null; }));
  }
  /** One task in the chat. With a swarm, several agents build the parts first and the main one puts them together. */
  async function task(text: string, said: string, images?: string[], approve?: (command: string, reason: string) => Promise<boolean>, own = false, stop?: AbortSignal) {
    const last = (loading = new AbortController()), signal = stop ? AbortSignal.any([stop, last.signal]) : last.signal;
    const run = active(), revive = (s: AbortSignal) => (run ? restart(run.engine, run.profile ?? "", s) : Promise.resolve());
    let put = text, built: string[] = [], late = () => {};
    try {
      if (d.hire && d.cfg.seats.on > 1 && !d.screen?.on && !images?.length && !(!own && justTalk(said))) {
        const t = await team(text, said, approve, own, signal, revive);
        if (t) { put = t.text; built = t.files; late = t.late; }
      }
    } finally { if (loading === last) loading = null; }
    if (signal.aborted) { ui.note("Stopped."); return { cancelled: true, shortened: false, toolOps: 0, steps: 0, truncated: false, wallMs: 0, finalText: "", userText: text } as TurnResult; }
    const more = { revive, ...(approve ? { approve } : {}) };
    /** The finished work is looked at in a fresh chat. With several places, this chat keeps its own meanwhile. */
    const see = (brief: string, s: AbortSignal) => {
      const other = () => look({ brief, cfg: d.cfg, signal: s, hire: d.hire!, read: content, exists: (f) => fs.existsSync(path.join(d.root, f)), revive, approve: (c, why) => (approve ? approve(c, why) : ui.approve(c, why, s)), now: (t) => ui.now(t) });
      return d.cfg.seats.on > 1 ? other() : aside(chatId, d.ctx.tokens(), other, TOO_LONG);
    };
    const r = await d.agent.runTurn(put, d.ctx, { ...more, ...(d.hire ? { look: see } : {}) }, images, own || put !== text);
    if (!r.cancelled && !r.error) late();
    const ends = !built.length || r.cancelled || r.error ? [] : [...built.filter((f) => !fs.existsSync(path.join(d.root, f))).map((f) => `${f} was planned, but does not exist.`), ...await loose(built)];
    if (!ends.length) return r;
    ui.note(`Not right yet: ${ends.join(" ")}`);
    const again = await d.agent.runTurn(tieText(ends), d.ctx, more, undefined, true);
    if (!again.cancelled && !again.error) late();
    return { ...again, toolOps: r.toolOps + again.toolOps, finalText: r.finalText, shortened: r.shortened || again.shortened };
  }
  /** null: one agent is enough. */
  async function team(text: string, said: string, approve: ((command: string, reason: string) => Promise<boolean>) | undefined, own: boolean, signal: AbortSignal, revive: (signal: AbortSignal) => Promise<void>) {
    const most = d.cfg.seats.on;
    let failed = false;
    ui.now("Splitting up the work");
    const split = () => d.agent.ask(d.ctx, planText(text, most), planFormat(most, d.cfg.thinking === "off" ? 0 : thinkingFields(d.cfg.thinks, d.cfg.thinking).thinking_budget_tokens as number | undefined), signal);
    const whole = (t: string) => { try { return !!JSON.parse(t.slice(t.indexOf("{"), t.lastIndexOf("}") + 1)); } catch { return false; } };
    const again = async () => { ui.now("Splitting up the work, second try"); await revive(signal); return split(); };
    const plan = await split().then((t) => (whole(t) ? t : again()), (e) => { if (signal.aborted) throw e; return again(); }).then((t) => readPlan(t, most)).catch((e) => { failed = true; if (!signal.aborted) ui.note(`The work was not split up: ${e.message}`); return null; });
    if (!plan || signal.aborted) { if (!signal.aborted && !failed) ui.note("One agent does this, as there is nothing to split up."); return null; }
    if (!own) {
      const v = new Versions(d.root).save(await names(), `Before "${said.slice(0, 80)}"`);
      if (v) ui.send("saved", { id: v.id, text: "Saved before the swarm began" });
    }
    let far = 0;
    const id = ++teams, states = plan.parts.map(() => ({ state: "working", text: "" }));
    ui.send("team", { id, parts: plan.parts.map((p) => ({ title: p.title, files: p.files })) });
    ui.now(`${plan.parts.length} agents are working`);
    const r = await work({
      cfg: d.cfg, goal: text, plan, signal, hire: d.hire!,
      exists: (f) => fs.existsSync(path.join(d.root, f)),
      save: (f, code) => { try { const at = safeResolve(d.root, f); fs.mkdirSync(path.dirname(at), { recursive: true }); fs.writeFileSync(at, code); } catch { /* then the agent is asked again */ } },
      read: content, revive,
      approve: (c, why, s) => (approve ? approve(c, why) : ui.approve(c, why, s)),
      onSpeed: (tokensPerSec) => ui.tell("stats", { tokensPerSec, agents: plan.parts.length }, "speed"),
      onState: (i, state, t) => {
        if (states[i]!.state === state && states[i]!.text === t) return;
        states[i] = { state, text: t };
        ui.tell("teamnow", { id, i, state, text: t }, `team${i}`);
        const busy = states.filter((s) => s.state === "working").length;
        far = Math.max(far, 1 - busy / plan.parts.length); // whoever is done may begin again, to help
        ui.now(busy ? `${busy} of ${plan.parts.length} agents are working` : "Putting the parts together", far);
      },
    });
    ui.send("teamend", { id, states });
    d.agent.changed();
    if (signal.aborted) { d.ctx.addNote(`The user asked: """${text}""" ${plan.parts.length} agents began to build it and were stopped, so these files may be missing or unfinished: ${plan.parts.flatMap((p) => p.files).join(", ")}.`); return null; }
    const count = (n: number, what: string) => `${n} ${what}${n > 1 ? "s" : ""}`, aid = [...(r.lent ? [`wrote ${count(r.lent, "file")}`] : []), ...(r.checked ? [`checked ${count(r.checked, "part")}`] : [])];
    ui.note(`${plan.parts.length} agents wrote ${r.tokens.toLocaleString("en-US")} tokens in ${Math.round(r.seconds)} s, ${Math.round(r.tokens / Math.max(1, r.seconds))} tokens/s together.${r.failed ? ` ${r.failed} did not finish.` : ""}${aid.length ? ` Those who were done early ${aid.join(" and ")} for others.` : ""}`);
    const files = plan.parts.flatMap((p) => p.files);
    /** Rows of agents that did not finish, once the last step is over. */
    const late = () => {
      const wrong = plan.parts.flatMap((p, i) => (states[i]!.state === "failed" ? [{ i, gone: p.files.filter((f) => !fs.existsSync(path.join(d.root, f))) }] : []));
      for (const { i, gone } of wrong) states[i] = gone.length ? { state: "failed", text: `${gone.join(", ")} ${gone.length > 1 ? "were" : "was"} not written` } : { state: "done", text: "Finished in the last step" };
      if (wrong.length) ui.send("teamend", { id, states });
    };
    return { text: finishText(text, plan, r.reports, await loose(files)), files, late };
  }
  function content(f: string) { try { return fs.readFileSync(path.join(d.root, f), "utf8"); } catch { return ""; } }
  /** Files with syntax errors, files of a page that were written but are loaded nowhere, and the other way round. */
  async function loose(files: string[]) {
    return [...broken(files, content), ...looseEnds(files, await names(), content, (f) => fs.existsSync(path.join(d.root, f)))];
  }
  /** Every text file of the project, as it is now. */
  async function names() { return (await new RepoScanner(d.root, createLogger(null, "versions")).scan()).files.map((f) => f.path); }
  async function goBack(id: string) {
    const r = new Versions(d.root).restore(id, await names()), n = (k: number) => `${k} ${k === 1 ? "file" : "files"}`;
    d.agent.changed();
    d.ctx.addNote(`The project went back to an earlier version ("${r.version.text}"). Read files again before you change them.`);
    ui.note(r.written.length + r.removed.length ? `Back at "${r.version.text}": ${n(r.written.length)} restored, ${r.removed.length} removed.${r.failed.length ? ` Not possible for ${r.failed.join(", ")}.` : ""}` : "The files are like that already.");
    if (r.before) ui.send("saved", { id: r.before.id, text: "The state before going back is saved too" });
  }
  /** Persistent mode: rounds until Stop. */
  async function last24(goal: string, images: string[]) {
    const me = (lasting = { stop: new AbortController(), wishes: [] as string[] }), signal = me.stop.signal, started = Date.now();
    const versions = new Versions(d.root), engine = active()?.engine ?? "", model = active()?.profile ?? "";
    ui.tell("persistent", { on: true });
    ui.note(`Persistent mode: tokencode keeps improving this project until you press Stop. Each round is saved, and you can go back to any of them. What you write meanwhile comes first in the next round.${d.cfg.verify ? "" : ' With a command under "Check after edits", each round is tested as well.'}`);
    // Nobody may be there to answer, so a question does not hold up the night.
    // Once nobody did, the next one waits only briefly.
    let alone = false;
    const approve = async (command: string, reason: string) => {
      const late = AbortSignal.timeout((d.patience ?? 90_000) / (alone ? 6 : 1)), ok = await ui.approve(command, reason, AbortSignal.any([signal, late]));
      alone = late.aborted;
      return ok;
    };
    let rounds = 0;
    try {
      rounds = await persist({
        goal, signal, team: () => (d.hire ? d.cfg.seats.on : 1),
        turn: async (text, first) => {
          hasRead(chatId, 0);
          const r = await task(text, first ? goal : text, first ? images : undefined, approve, !first, signal);
          hasRead(chatId, d.ctx.tokens());
          save();
          return r;
        },
        check: async () => (d.cfg.verify ? d.agent.check({ jobs: d.jobs, root: d.root, cfg: d.cfg, signal }) : null),
        save: async (text, ok) => versions.save(await names(), text, ok),
        back: (v) => goBack(v.id),
        wishes: () => me.wishes.splice(0),
        revive: async () => { if (engine && !active()) { ui.note("The engine ended. Starting it again."); await load(engine, model); } },
        onRound: (r) => ui.send("round", { text: `Round ${r.n}: ${r.area}` }),
        onSaved: (r, v) => { ui.send("saved", { id: v.id, text: `Round ${r.n} saved${v.ok ? "" : ", but the check failed"}: ${r.text}` }); save(); },
        note: (t) => ui.note(t),
      });
    } catch (e: any) { ui.error(String(e?.message ?? e)); }
    lasting = null;
    running = false;
    const min = Math.round((Date.now() - started) / 60_000);
    ui.tell("persistent", { on: false });
    ui.note(`Persistent mode ended after ${rounds} ${rounds === 1 ? "round" : "rounds"} and ${min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`}.`);
    ui.send("done");
    save();
  }

  /** 3D from text goes through a picture, which the picture model makes first. Each has the card for itself. */
  async function shape(m: studio.Maker, text: string, images: string[], signal: AbortSignal): Promise<studio.Made> {
    const seed = studio.wish(text, "picture").seed;
    let from = images[0] ?? (last && /^\s*(make|turn|convert)?\s*(it|this|that)\b/i.test(text) && studio.made(last) ? `data:image/png;base64,${fs.readFileSync(studio.made(last)!).toString("base64")}` : undefined);
    if (!from) {
      const painter = studio.MAKERS.find((x) => x.kind === "picture")!;
      if (!studio.installed(painter)) throw new Error(`Attach a picture of the thing. To start from text alone, download ${painter.name} from the model menu as well: it makes the picture that the shape is built from.`);
      try {
        ui.now(`Loading ${painter.name}`);
        await studio.load(painter, signal);
        const p = await studio.make(painter, studio.forShape(text), { width: 1024, height: 1024, seconds: 0, seed }, [], signal, (t, part) => ui.now(`First a picture: ${t.toLowerCase()}`, part));
        last = p.file;
        ui.send("made", { file: p.file, kind: "picture", text });
        from = `data:image/png;base64,${fs.readFileSync(studio.made(p.file)!).toString("base64")}`;
      } finally { await studio.load(m, signal); }
    }
    return studio.sculpt(m, from, text, seed, signal, (t, part) => ui.now(t, part));
  }

  /** One message to a model for pictures, video or 3D. */
  async function draw(m: studio.Maker, text: string, images: string[]) {
    const stop = (loading = new AbortController()), start = Date.now();
    try {
      if (m.kind === "3D") {
        const r = await shape(m, text, images, stop.signal), s = Math.round(r.seconds);
        ui.send("made", { file: r.file, kind: m.kind, text });
        ui.note(`${studio.about(r.file)}, seed ${r.seed}, made in ${s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`}. Saved as ${r.file} in ${studio.gallery()}.`);
        return;
      }
      const from = images.length ? images : last && studio.isChange(text) && studio.made(last) ? [`data:image/png;base64,${fs.readFileSync(studio.made(last)!).toString("base64")}`] : [];
      const w = studio.wish(text, m.kind, from[0] ? studio.shapeOf(from[0]) : undefined);
      if (!images.length && from.length) ui.note(m.kind === "video" ? "Starting from the last picture." : "Changing the last picture. For a new one, describe it from the start.");
      const r = await studio.make(m, text, w, from, stop.signal, (t, part) => ui.now(t, part));
      if (m.kind === "picture") last = r.file;
      ui.send("made", { file: r.file, kind: m.kind, text });
      const s = Math.round(r.seconds);
      ui.note(`${w.width} × ${w.height}${m.kind === "video" ? `, ${w.seconds} s` : ""}, seed ${r.seed}, made in ${s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`}. Saved as ${r.file} in ${studio.gallery()}.`);
    } catch (e: any) {
      if (stop.signal.aborted) ui.note(`Stopped after ${Math.round((Date.now() - start) / 1000)} s.`);
      else ui.error(active() || drawing() ? e.message : `The engine for ${m.kit.of} ended. Choose ${m.name} in the model menu to start it again. If this repeats, close other programs or ask for a smaller size.`);
    } finally { running = false; loading = null; ui.send("done"); save(); }
  }

  /** false when it failed, null when it was stopped. */
  async function load(engine: string, model: string): Promise<boolean | null> {
    running = true;
    loading = new AbortController();
    stopReading();
    let good = false;
    ui.send("busy");
    ui.now(`Loading ${model || engine}`);
    try {
      if (["local", "basalt", studio.STUDIO].includes(engine) || launchers().some((l) => l.name === engine)) { const t = await boost.auto(); if (t) ui.note(t); }
      const maker = engine === studio.STUDIO ? studio.maker(model) : undefined;
      if (maker) {
        if (!studio.installed(maker)) throw new Error(`${maker.name} is not downloaded yet.`);
        await studio.load(maker, loading.signal);
        if (maker.kind === "3D") ui.note(`Ready: ${maker.name}. Attach a picture of one thing${studio.installed(studio.MAKERS[0]!) ? ", or describe it" : ""}. Say "high detail" for a finer model, which takes longer and needs more than 8 GB on the card. 3D is new and nobody has tried it on a graphics card yet. To write code again, choose a chat model.`);
        else ui.note(maker.kind === "video" ? `Ready: ${maker.name}. Describe a clip, or attach a picture to bring it to life. Say "vertical" or "5 seconds" for another shape or length. To write code again, choose a chat model.`
          : `Ready: ${maker.name}. Describe a picture, or attach one and say what to change. Say "portrait", "wide" or "1280x720" for another shape. To write code again, choose a chat model.`);
        return true;
      }
      studio.leave();
      offer();
      if (engine === "local") await quickEngine(model, loading.signal);
      await selectModel(d.cfg, engine, model || undefined, { own: true, signal: loading.signal, status: (t) => (/^(Starting|Still loading) /.test(t) ? undefined : ui.note(t)) });
      good = true;
      ui.note(`Ready: ${d.cfg.model} on ${d.cfg.engine}.`);
      return true;
    } catch (e: any) {
      ui.error(e.message);
      return loading?.signal.aborted ? null : false;
    } finally {
      running = !!lasting;
      loading = null;
      ui.send(lasting ? "busy" : "done");
      if (good && !lasting) void readAhead();
    }
  }
}
