/** OpenAI-compatible engines tokencode can talk to, and switching between them. */
import type { Config } from "./types";

import { BASALT_PORT, profiles } from "./basalt";
import { launcherFor, launchers, runLauncher, servers, usedPort, useFor, type Launcher } from "./launchers";
import { active, serving, startServer, stopServer } from "./launcher";
import { fit, others, safe, settled, type Ready } from "./tune";
import * as dory from "./dory";
import { thinksOf, type Level } from "./thinking";
import { seatsFor, whyAlone } from "./swarm";
import path from "node:path";
import { findLlamaServer, findModels, isDory, launchArgs, LOCAL_PORT, modelSettings, rememberModel, saveSettings, type LocalModel } from "./models";

export interface Engine { name: string; base: string; apiKey?: string; start?: string; models?: Record<string, string | string[]>; fallback?: Record<string, string[]>; /** the user's own start file */ launcher?: Launcher }

const BUILTIN: Engine[] = [
  { name: "llamacpp", base: "http://localhost:8080/v1" },
  { name: "strata", base: "http://127.0.0.1:8080/v1" }, // shares llama-server's default port: run one at a time
  { name: "atomic", base: "http://localhost:1337/v1" },
];
const baseOf = (endpoint: string) => endpoint.replace(/\/chat\/completions\/?$/, "");
const original = new WeakMap<Config, { endpoint: string; apiKey: string; maxContextTokens: number; maxTokens: number }>();

function remember(cfg: Config) {
  let o = original.get(cfg);
  if (!o) original.set(cfg, (o = { endpoint: cfg.endpoint, apiKey: cfg.apiKey, maxContextTokens: cfg.maxContextTokens, maxTokens: cfg.maxTokens }));
  return o;
}

const scans = new WeakMap<Config, { at: number; engine: Engine | null; server: string | null; found: LocalModel[] }>();

/** Look again now, for example after a download. */
export const rescan = (cfg: Config) => void scans.delete(cfg);

/** Every GGUF found on this machine, each startable with tokencode's default settings. */
function localEngine(cfg: Config): Engine | null {
  const hit = scans.get(cfg);
  if (hit && Date.now() - hit.at < 10_000) return hit.engine;
  const server = findLlamaServer(cfg.llamaServer);
  const found = server ? findModels(cfg.modelDirs) : [];
  const context = cfg.autoContext ? 32768 : remember(cfg).maxContextTokens; // selectModel works out the real one
  const engine: Engine | null = found.length
    ? {
        name: "local",
        base: `http://127.0.0.1:${LOCAL_PORT}/v1`,
        models: Object.fromEntries(found.map((m) => [m.name, launchArgs(dory.serverFor(server!, m.file), m, context).full])),
        fallback: Object.fromEntries(found.map((m) => [m.name, launchArgs(dory.serverFor(server!, m.file), m, context).minimal])),
      }
    : null;
  scans.set(cfg, { at: Date.now(), engine, server, found });
  return engine;
}
/** A model file of the "local" engine, with the llama.cpp that runs it. */
export function localModel(cfg: Config, name: string): { server: string; model: LocalModel } | null {
  localEngine(cfg);
  const s = scans.get(cfg), model = s?.found.find((m) => m.name === name);
  return s?.server && model ? { server: dory.serverFor(s.server, model.file), model } : null;
}
/** Every model file tokencode can start, and the llama.cpp it would use. */
export function localModels(cfg: Config): { server: string; models: LocalModel[] } | null {
  localEngine(cfg);
  const s = scans.get(cfg);
  return s?.server ? { server: s.server, models: s.found } : null;
}
export const contextLimit = (cfg: Config) => (cfg.autoContext ? Infinity : remember(cfg).maxContextTokens); // not the size of the last model

export function engines(cfg: Config): Engine[] {
  const o = remember(cfg);
  const map = new Map(BUILTIN.map((e) => [e.name, e]));
  for (const [name, e] of Object.entries(cfg.engines ?? {})) {
    const base = e.url?.replace(/\/$/, "") ?? map.get(name)?.base;
    if (base) map.set(name, { name, base, apiKey: e.apiKey, start: e.start, models: e.models });
  }
  const local = localEngine(cfg);
  if (local) map.set("local", local);
  const s = scans.get(cfg);
  for (const l of launchers([...new Set([...(s?.server ? [path.dirname(s.server)] : []), ...(s?.found ?? []).map((m) => path.dirname(m.file))])])) {
    if (!map.has(l.name)) map.set(l.name, { name: l.name, base: `http://127.0.0.1:${l.port}/v1`, apiKey: l.apiKey, models: { [l.label]: runLauncher(l) }, launcher: l });
  }
  const packs = profiles();
  if (Object.keys(packs).length) map.set("basalt", { name: "basalt", base: `http://127.0.0.1:${BASALT_PORT}/v1`, models: packs });
  const base = baseOf(o.endpoint);
  if (![...map.values()].some((e) => e.base === base)) map.set("configured", { name: "configured", base, apiKey: o.apiKey });
  return [...map.values()];
}

export function currentEngine(cfg: Config): string {
  const all = engines(cfg);
  return (all.find((e) => e.name === cfg.engine && e.base === baseOf(cfg.endpoint)) ?? all.find((e) => e.base === baseOf(cfg.endpoint)))?.name ?? "configured";
}

export async function listModels(e: Engine): Promise<string[] | null> {
  try {
    const res = await fetch(`${e.base}/models`, { signal: AbortSignal.timeout(1500), headers: e.apiKey ? { authorization: `Bearer ${e.apiKey}` } : {} });
    if (!res.ok) return null;
    const body: any = await res.json();
    return (body.data ?? []).map((m: any) => String(m.id)).filter(Boolean);
  } catch {
    return null;
  }
}

const size = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 1024 ? v : undefined);

/**
 * Ask the server how much context the active model really has, and apply it. Also refreshes vision and the levels of thinking.
 * Training-length fields (n_ctx_train) are ignored: the server may be running with far less.
 */
export async function detectContext(cfg: Config): Promise<{ size: number; detected: boolean }> {
  const o = remember(cfg);
  const base = baseOf(cfg.endpoint);
  const get = async (url: URL | string): Promise<any> => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1500), headers: cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {} });
      return res.ok ? await res.json() : null;
    } catch {
      return null;
    }
  };
  const propsUrl = new URL("/props", base);
  propsUrl.searchParams.set("model", cfg.model); // llama.cpp router mode
  const props = await get(propsUrl);
  cfg.vision = props?.modalities?.vision === true;
  cfg.thinks = thinksOf(props);
  cfg.thinking = cfg.thinks ? modelSettings()[cfg.model]?.thinking ?? null : null;
  let n = size(props?.default_generation_settings?.n_ctx); // per slot
  if (!n) {
    const list: any[] = (await get(`${base}/models`))?.data ?? [];
    const m = list.find((x) => x.id === cfg.model) ?? (list.length === 1 ? list[0] : undefined);
    n = size(m?.meta?.n_ctx) ?? size(m?.context_length) ?? size(m?.context_window) ?? size(m?.max_context_length) ?? size(m?.max_model_len);
  }
  cfg.maxContextTokens = n ? (cfg.autoContext ? n : Math.min(o.maxContextTokens, n)) : o.maxContextTokens;
  cfg.maxTokens = Math.min(o.maxTokens, Math.max(Math.min(4096, Math.floor(cfg.maxContextTokens / 4)), Math.floor(cfg.maxContextTokens * 0.15))); // the conversation takes up to 75%, and the last step may add to that
  return { size: cfg.maxContextTokens, detected: !!n };
}

/** How long the active model thinks from now on, also after a restart. */
export function chooseThinking(cfg: Config, level: Level): void {
  cfg.thinking = level;
  saveSettings(cfg.model, { thinking: level });
}

/** Point tokencode at an engine and model. Returns what was chosen; throws if the engine is not answering. */
export async function useModel(cfg: Config, name: string, model?: string): Promise<{ model: string; context: number }> {
  const o = remember(cfg);
  const engine = engines(cfg).find((e) => e.name === name);
  if (!engine) throw new Error(`unknown engine "${name}". Known: ${engines(cfg).map((e) => e.name).join(", ")}`);
  const models = await listModels(engine);
  if (!models) throw new Error(`${name} is not answering at ${engine.base}`);
  const chosen = model || (models.includes(cfg.model) ? cfg.model : models[0]);
  if (!chosen || (models.length && !models.includes(chosen))) throw new Error(`${name} does not offer "${chosen ?? ""}". Available: ${models.join(", ") || "none loaded"}`);
  cfg.engine = name;
  cfg.endpoint = `${engine.base}/chat/completions`;
  cfg.apiKey = engine.apiKey ?? (engine.base === baseOf(o.endpoint) ? o.apiKey : ""); // never send one engine's key to another
  cfg.model = chosen;
  cfg.seats = { can: 0, on: 1, why: `A swarm works with models that tokencode loads itself. This one runs in ${name}.` };
  await detectContext(cfg);
  return { model: chosen, context: cfg.maxContextTokens };
}

/** What the menu offers: your profiles first (startable even when nothing is running), then served models. */
export async function choices(cfg: Config): Promise<{ name: string; base: string; models: string[] | null; running: string | null; file?: string; /** model → the start file that loading it runs */ uses?: Record<string, string> }[]> {
  const run = active();
  return Promise.all(engines(cfg).map(async (e) => {
    const profiles = Object.keys(e.models ?? {});
    // While tokencode's own server holds a port, only its engine should claim what is served there.
    // A start file is listed under its own name only, whatever else answers on its port.
    const served = e.launcher || (run && new URL(run.base).port === new URL(e.base).port) ? null : await listModels(e);
    const models = [...new Set([...profiles, ...(served ?? [])])];
    return { name: e.name, base: e.base, models: models.length || served ? models : null, running: run?.engine === e.name ? run.profile : null,
      ...(e.launcher ? { file: e.launcher.file } : {}),
      ...(e.name === "local" ? { uses: Object.fromEntries((scans.get(cfg)?.found ?? []).flatMap((m) => { const f = launcherFor(m.file); return f ? [[m.name, path.basename(f)]] : []; })) } : {}) };
  }));
}

/** Like useModel, but first starts the engine with the user's command when there is one for this choice. */
export async function selectModel(
  cfg: Config, name: string, model?: string,
  opts: { signal?: AbortSignal; status?: (text: string) => void; /** the user chose it: start files may stand in for a model, and are remembered */ own?: boolean } = {},
): Promise<{ model: string; context: number }> {
  remember(cfg);
  const engine = engines(cfg).find((e) => e.name === name);
  if (!engine) return useModel(cfg, name, model);
  const profile = model ?? Object.keys(engine.models ?? {})[0];
  const own = profile ? engine.models?.[profile] : undefined;
  // An engine-wide start command is only needed when nothing is answering.
  const command = own ?? (engine.start && !(await listModels(engine)) ? engine.start : undefined);
  if (!command) return useModel(cfg, name, model);
  const mine = opts.own && name === "local" && profile ? launcherFor(localModel(cfg, profile)?.model.file ?? "") : null;
  const by = mine ? engines(cfg).find((e) => e.launcher?.file === mine) : undefined;
  if (by) {
    opts.status?.(`Using your start file ${by.name} for this model.`);
    return selectModel(cfg, by.name, undefined, opts);
  }
  if (engine.launcher) return runOwn(cfg, engine, engine.launcher, profile!, command, opts);
  const start = (cmd: string | string[]) => startServer({ engine: name, profile: profile ?? name, base: engine.base, apiKey: engine.apiKey, command: cmd, ...opts });
  let local = name === "local" && profile ? localModel(cfg, profile) : null;
  if (local && isDory(local.model.file) && dory.missing(local.server)) {
    await dory.install(opts.signal ?? new AbortController().signal, opts.status);
    local = localModel(cfg, profile!);
  }
  let tuned = command, plain = profile ? engine.fallback?.[profile] : undefined, seats = cfg.seats;
  const fewer: { n: number; command: string[] }[] = [];
  if (local && !(await serving(name, profile!))) {
    await stopServer(); // first, so that its memory counts as free
    const known = settled(local.model, local.server), server = known?.server ?? local.server;
    const f = await fit(server, local.model, contextLimit(cfg));
    if (f.note) opts.status?.(f.note);
    const can = seatsFor(f.context, f.whole, f.layout?.window), on = can > 1 && modelSettings()[local.model.file]?.swarm ? can : 1;
    seats = { can, on, why: can > 1 ? undefined : await alone(server, local.model, f, contextLimit(cfg)) };
    const model = local.model, args = (n: number) => launchArgs(server, model, f.context, [...f.kv, ...(known ? safe(known.args, f) : f.args)], n).full;
    tuned = args(on);
    for (let n = on >> 1; n >= 1 && on > 1; n >>= 1) fewer.push({ n, command: args(n) });
    plain = launchArgs(server, local.model, Math.min(65536, Math.max(8192, Math.floor(f.context / 2)))).minimal;
  }
  try {
    if (!local || !(await serving(name, profile!))) await start(tuned).catch(async (err) => {
      for (const { n, command } of fewer) {
        if (opts.signal?.aborted) break;
        opts.status?.(n > 1 ? `There is no room for ${seats.on} agents. Trying ${n}.` : "There is no room for a swarm with this model, so one agent works.");
        try { await start(command); seats = { can: n > 1 ? n : 0, on: n, why: n > 1 ? undefined : TIGHT }; if (n === 1) saveSettings(local!.model.file, { swarm: false }); return; } catch { /* one less */ }
      }
      throw err;
    });
  } catch (err: any) {
    if (!plain || opts.signal?.aborted) throw err;
    opts.status?.("That llama.cpp rejected the tuned settings; retrying with basic ones…");
    seats = { can: 0, on: 1, why: "This llama.cpp loads the model only with basic settings, which leave no room for a swarm." };
    await start(plain);
  }
  const served = (await listModels(engine)) ?? [];
  // A profile name is your label; the server has its own id for the same model.
  const result = await useModel(cfg, name, model && served.includes(model) ? model : served[0]);
  if (local) cfg.seats = seats;
  rememberModel(name, profile ?? result.model);
  return result;
}

const TIGHT = "This model is too large to swarm on your PC. It did not start with room for more agents.";
async function alone(server: string, m: LocalModel, f: Ready, limit: number): Promise<string> {
  try {
    const o = await others(server, m, limit);
    return whyAlone(f.context, Math.min(f.layout!.context, limit), (c) => { const r = o.at(c); return r.context < c ? 0 : seatsFor(r.context, r.whole, r.layout?.window); }, o.free.vram, o.card(24576));
  } catch { return "tokencode cannot tell how much memory this model takes, so there is no swarm with it."; } // an unusual file
}

/** The user's start file, run as it is. Nothing is added to it, and no other settings are tried when it fails. */
async function runOwn(cfg: Config, e: Engine, l: Launcher, profile: string, command: string | string[], opts: { signal?: AbortSignal; status?: (text: string) => void; own?: boolean }) {
  const is = (id: string) => [l.label, l.alias].some((n) => n && id.toLowerCase().includes(n.toLowerCase()));
  const ours = active()?.engine === e.name, there = ours ? null : await listModels(e);
  if (there?.some(is) && new URL(active()?.base ?? "http://x:1").port !== String(l.port)) opts.status?.(`${l.name} is already running, so tokencode uses it as it is.`);
  else {
    if (l.closed) throw new Error(`${l.name} also opens another program, and its llama.cpp settings cannot be read from it. Start it yourself, wait until the model has loaded, then choose "Copy settings from running llama.cpp" in the model menu.`);
    if (l.only && !l.copied) opts.status?.(`${l.name} also opens another program, so tokencode runs just its llama-server line, with the same settings.`);
    if (!ours) await stopServer();
    const before = servers();
    // The file may use another port than the one tokencode could read from it, so the running server is asked.
    const find = () => { const s = [...servers()].find(([pid]) => !before.has(pid)); return s && { pid: s[0], base: `http://127.0.0.1:${s[1]}/v1` }; };
    await startServer({ engine: e.name, profile, base: e.base, apiKey: e.apiKey, command, cwd: l.only?.cwd ?? path.dirname(l.file), env: l.only?.env, keys: l.only ? undefined : l.keys, find, signal: opts.signal, status: opts.status });
    const port = Number(new URL(active()?.base ?? e.base).port);
    if (port !== l.port) usedPort(l.file, port);
  }
  const result = await useModel(cfg, e.name);
  cfg.seats.why = "This model runs with your own start file, so tokencode cannot make room for a swarm.";
  if (l.model && opts.own) useFor(l.model, l.file); // from now on, loading this model runs the file
  rememberModel(e.name, profile);
  return result;
}
