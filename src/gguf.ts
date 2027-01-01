/** Reads the start of a GGUF file: what the model is and how its bytes are used. Never loads the weights. */
import { DORY_LOOPS } from "./models";

export interface Layout {
  arch: string;
  /** Longest context it was trained for. */
  context: number;
  /** Bytes that must be in memory, and the part of them that is mixture-of-experts weights. */
  resident: number;
  experts: number;
  /** Share of the experts used for each token (1 when there are none). */
  active: number;
  /** Bytes llama.cpp reads from disk as needed instead of keeping in memory. */
  lazy: number;
  /** Bits per weight, without the lazy part. */
  bits: number;
  /** Bytes of context memory per token. */
  perToken: number;
  /** Bytes for layers that only remember a fixed stretch, however long the context is. */
  window: number;
  /** How often the average layer runs per token: above 1 for looped models. */
  passes: number;
  /** Has layers that guess the next tokens. */
  mtp?: boolean;
  layers?: number;
  /** Like perToken, with the context in 8 bits. Only known when llama.cpp measured it. */
  perTokenSmall?: number;
  /** Bytes of experts in each layer. They differ a lot, and the last layers are often the largest. */
  each?: number[];
  /** Bytes of the layers that guess. They are in none of the other numbers: llama.cpp loads them only when they are used. */
  guess?: number;
  /** Bytes of the word list, which stays in memory when the file has a separate one for the output. */
  words?: number;
  /** How many words it knows. */
  vocab?: number;
  /** It scores the whole context for every token it reads, so its working memory grows with both. */
  scores?: boolean;
  /** Bytes on an NVIDIA card besides experts and context, as seen with this model loaded there. */
  card?: number;
}

class NeedMore extends Error {}
const LAZY = /^per_layer_token_embd\./; // read on demand by llama.cpp when larger than 4 GiB
const LAZY_MIN = 4 * 1024 ** 3;

interface Header { meta: Map<string, any>; tensors: { name: string; count: number; bytes: number }[] }

/** Throws NeedMore when `buf` ends before the header does. */
export function parseHeader(buf: Uint8Array, fileSize: number): Header {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength), text = new TextDecoder();
  let at = 0;
  const take = (n: number) => { const p = at; if (p + n > buf.length) throw new NeedMore(); at += n; return p; };
  const u32 = () => view.getUint32(take(4), true);
  const u64 = () => { const n = Number(view.getBigUint64(take(8), true)); if (!Number.isSafeInteger(n)) throw new Error("bad GGUF header"); return n; };
  const str = () => { const n = u64(); if (n > 50_000_000) throw new Error("bad GGUF header"); const p = take(n); return text.decode(buf.subarray(p, p + n)); };
  const SIZE: Record<number, number> = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
  const value = (type: number): any => {
    if (type === 8) return str();
    if (type === 9) {
      const inner = u32(), n = u64();
      if (inner !== 8 && inner !== 9 && n > 4096) { take((SIZE[inner] ?? 1) * n); return []; }
      const keep = n <= 4096, out: any[] = [];
      for (let i = 0; i < n; i++) {
        if (inner === 8 && !keep) take(u64()); // token lists are large and not needed
        else out.push(value(inner));
      }
      return out;
    }
    const size = SIZE[type];
    if (!size) throw new Error("bad GGUF header");
    const p = take(size);
    switch (type) {
      case 0: return view.getUint8(p);
      case 1: return view.getInt8(p);
      case 2: return view.getUint16(p, true);
      case 3: return view.getInt16(p, true);
      case 4: return view.getUint32(p, true);
      case 5: return view.getInt32(p, true);
      case 6: return view.getFloat32(p, true);
      case 7: return view.getUint8(p) !== 0;
      case 10: return Number(view.getBigUint64(p, true));
      case 11: return Number(view.getBigInt64(p, true));
      default: return view.getFloat64(p, true);
    }
  };
  if (u32() !== 0x46554747) throw new Error("this is not a GGUF file");
  if (u32() < 2) throw new Error("this GGUF version is too old");
  const nTensors = u64(), nMeta = u64();
  if (nTensors > 1_000_000 || nMeta > 100_000) throw new Error("bad GGUF header");
  const meta = new Map<string, any>();
  for (let i = 0; i < nMeta; i++) { const k = str(); meta.set(k, value(u32())); }
  const raw: { name: string; count: number; offset: number }[] = [];
  for (let i = 0; i < nTensors; i++) {
    const name = str(), dims = u32();
    let count = 1;
    for (let d = 0; d < dims; d++) count *= u64();
    u32(); // type: sizes come from the offsets, so new quantisation types need no table here
    raw.push({ name, count, offset: u64() });
  }
  const align = Number(meta.get("general.alignment") ?? 32), data = Math.ceil(at / align) * align;
  raw.sort((a, b) => a.offset - b.offset);
  return { meta, tensors: raw.map((t, i) => ({ name: t.name, count: t.count, bytes: Math.max(0, (raw[i + 1]?.offset ?? fileSize - data) - t.offset) })) };
}

/** `headers` is one per part of a split file, first part first. */
export function layout(headers: Header[]): Layout {
  const meta = headers[0]!.meta, arch = String(meta.get("general.architecture") ?? "unknown");
  const get = (k: string) => meta.get(`${arch}.${k}`);
  const max = (v: any): number => (Array.isArray(v) ? v.reduce((a: number, b: number) => Math.max(a, Number(b) || 0), 0) : Number(v) || 0);
  const layers = max(get("block_count")) - Math.min(max(get("nextn_predict_layers")), max(get("block_count")) - 1);
  let resident = 0, experts = 0, lazy = 0, count = 0, guess = 0, words = 0, vocab = 0, output = false, scores = false;
  const each: number[] = Array(Math.max(0, layers)).fill(0);
  for (const t of headers.flatMap((h) => h.tensors)) {
    if (LAZY.test(t.name) && t.bytes > LAZY_MIN) { lazy += t.bytes; continue; }
    const layer = Number(t.name.match(/^blk\.(\d+)\./)?.[1] ?? -1);
    if (layer >= layers) { guess += t.bytes; continue; }
    resident += t.bytes;
    count += t.count;
    if (/_exps\b/.test(t.name)) { experts += t.bytes; if (layer >= 0) each[layer]! += t.bytes; }
    if (t.name === "token_embd.weight") { words = t.bytes; vocab = t.count / (max(get("embedding_length")) || Infinity); }
    if (t.name === "output.weight") output = true;
    if (/\.indexer\./.test(t.name)) scores = true;
  }
  const heads = max(get("attention.head_count")) || 1, width = max(get("embedding_length"));
  const key = max(get("attention.key_length")) || width / heads, val = max(get("attention.value_length")) || width / heads;
  const at = (v: any, i: number) => (Array.isArray(v) ? v[i] : v);
  const kv = get("attention.head_count_kv"), recurrent = get("attention.recurrent_layers"), sliding = get("attention.sliding_window_pattern"), span = max(get("attention.sliding_window"));
  const keySwa = max(get("attention.key_length_swa")) || key, valSwa = max(get("attention.value_length_swa")) || val;
  const from = max(get("loop.start")), to = max(get("loop.end")), loops = Math.max(1, max(get("loop.count")));
  let perToken = 0, window = 0, runs = 0;
  for (let i = 0; i < layers; i++) {
    const n = i >= from && i < to ? loops : 1, h = Number(at(kv, i) ?? heads);
    runs += n;
    if (Array.isArray(recurrent) && recurrent[i]) continue;
    // 16 bits per value. A sliding layer keeps its window and the batch being read.
    if (span && Array.isArray(sliding) && sliding[i]) window += n * h * (keySwa + valSwa) * 2 * (span + 512);
    else perToken += n * h * (key + val) * 2;
  }
  // Dory 2.0 repeats its middle layers, and keeps context only for those marked * (tokencode asks for two passes).
  const pattern = get("layer_pattern");
  if (arch === "dory2" && typeof pattern === "string") {
    const first = max(get("input_layer_count")), again = first + max(get("recurrent_layer_count"));
    perToken = runs = 0;
    for (let i = 0; i < pattern.length; i++) {
      const n = i >= first && i < again ? DORY_LOOPS : 1;
      runs += n;
      if (pattern[i] === "*") perToken += n * max(kv) * (key + val) * 2;
    }
  }
  const total = max(get("expert_count")), used = max(get("expert_used_count"));
  return {
    arch, context: max(get("context_length")) || 32768, resident, experts, lazy,
    active: total && used ? used / total : 1,
    bits: count ? (resident * 8) / count : 0,
    perToken, window, passes: layers ? runs / layers : 1, mtp: max(get("nextn_predict_layers")) > 0, layers,
    ...(experts ? { each, words: output ? words : 0, vocab } : {}), ...(guess ? { guess } : {}), ...(scores ? { scores } : {}),
  };
}

/** Reads only as much of the file as its header needs. */
export async function readLayout(parts: { url: string; bytes: number }[], fetcher: typeof fetch = fetch, signal?: AbortSignal): Promise<Layout> {
  const read = async (p: { url: string; bytes: number }): Promise<Header> => {
    const stop = new AbortController(), abort = () => stop.abort();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const res = await fetcher(p.url, { headers: { range: `bytes=0-${Math.min(p.bytes, 96 * 1024 ** 2) - 1}` }, signal: stop.signal });
      if (!res.ok || !res.body) throw new Error(`could not read the model file (HTTP ${res.status})`);
      let buf = new Uint8Array(1 << 20), size = 0, tryAt = 1 << 18;
      for await (const chunk of res.body as any as AsyncIterable<Uint8Array>) {
        while (size + chunk.length > buf.length) { const bigger = new Uint8Array(buf.length * 2); bigger.set(buf.subarray(0, size)); buf = bigger; }
        buf.set(chunk, size);
        size += chunk.length;
        if (size < tryAt) continue;
        tryAt = size * 1.5;
        try { return parseHeader(buf.subarray(0, size), p.bytes); } catch (e) { if (!(e instanceof NeedMore)) throw e; }
        if (size > 96 * 1024 ** 2) break;
      }
      try { return parseHeader(buf.subarray(0, size), p.bytes); } catch (e) { throw e instanceof NeedMore ? new Error("the model file is cut short") : e; }
    } finally {
      signal?.removeEventListener("abort", abort);
      stop.abort(); // do not download the rest
    }
  };
  return layout(await Promise.all(parts.map(read)));
}
