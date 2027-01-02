/** Draws a 3D file (GLB) as a picture from any side, so that the page and the window need nothing of their own for it, and a model that sees can look at it. */
import { deflateSync, inflateSync } from "node:zlib";

/** Three numbers per corner for place and normal, two for the place in the texture, three corners per face. */
export interface Solid { at: Float32Array; out: Float32Array | null; uv: Float32Array | null; faces: Uint32Array; skin: Skin | null; size: [number, number, number] }
export interface Skin { width: number; height: number; rgba: Uint8Array }

/** PNG with 8 bits per channel and without interlacing, which is what the engine writes. */
export function readPng(b: Uint8Array): Skin | null {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length < 33 || v.getUint32(0) !== 0x89504e47) return null;
  const width = v.getUint32(16), height = v.getUint32(20), n = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[b[25]!];
  if (!n || b[24] !== 8 || b[28] || !width || !height || width * height > 8192 * 8192) return null;
  const parts: Uint8Array[] = [];
  for (let p = 8; p + 12 <= b.length; p += 12 + v.getUint32(p)) if (v.getUint32(p + 4) === 0x49444154) parts.push(b.subarray(p + 8, p + 8 + v.getUint32(p)));
  const raw = inflateSync(Buffer.concat(parts), { maxOutputLength: (width * n + 1) * height }), line = width * n, rgba = new Uint8Array(width * height * 4);
  if (raw.length < (line + 1) * height) return null;
  let up = new Uint8Array(line), now = new Uint8Array(line);
  for (let y = 0; y < height; y++) {
    const from = y * (line + 1) + 1, how = raw[from - 1]!;
    for (let x = 0; x < line; x++) {
      const a = x >= n ? now[x - n]! : 0, u = up[x]!, c = x >= n ? up[x - n]! : 0;
      let add = 0;
      if (how === 1) add = a;
      else if (how === 2) add = u;
      else if (how === 3) add = (a + u) >> 1;
      else if (how === 4) { const p = a + u - c, pa = Math.abs(p - a), pb = Math.abs(p - u), pc = Math.abs(p - c); add = pa <= pb && pa <= pc ? a : pb <= pc ? u : c; }
      now[x] = raw[from + x]! + add;
    }
    for (let x = 0, o = y * width * 4; x < width; x++, o += 4) {
      const i = x * n, grey = n < 3;
      rgba[o] = now[i]!; rgba[o + 1] = now[grey ? i : i + 1]!; rgba[o + 2] = now[grey ? i : i + 2]!; rgba[o + 3] = n === 4 ? now[i + 3]! : n === 2 ? now[i + 1]! : 255;
    }
    [up, now] = [now, up];
  }
  return { width, height, rgba };
}

const CRC = Uint32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
export function writePng(s: Skin): Buffer {
  const line = s.width * 4, raw = Buffer.alloc((line + 1) * s.height);
  for (let y = 0; y < s.height; y++) raw.set(s.rgba.subarray(y * line, (y + 1) * line), y * (line + 1) + 1);
  const chunk = (name: string, data: Uint8Array) => {
    const b = Buffer.alloc(data.length + 12);
    b.writeUInt32BE(data.length, 0); b.write(name, 4, "latin1"); b.set(data, 8);
    let c = 0xffffffff;
    for (let i = 4; i < data.length + 8; i++) c = CRC[(c ^ b[i]!) & 255]! ^ (c >>> 8);
    b.writeUInt32BE((c ^ 0xffffffff) >>> 0, data.length + 8);
    return b;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(s.width, 0); head.writeUInt32BE(s.height, 4); head.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(raw, { level: 1 })), chunk("IEND", new Uint8Array())]);
}

/** The first part of the first shape in the file: the engine writes exactly one. */
export function readGlb(b: Uint8Array): Solid {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength), bad = () => new Error("This is not a 3D file that can be shown.");
  if (b.length < 28 || v.getUint32(0, true) !== 0x46546c67 || v.getUint32(16, true) !== 0x4e4f534a) throw bad();
  const long = v.getUint32(12, true), g = JSON.parse(new TextDecoder().decode(b.subarray(20, 20 + long))), body = b.subarray(28 + long);
  const view = (i: number) => { const w = g.bufferViews[i]; return body.subarray(w.byteOffset ?? 0, (w.byteOffset ?? 0) + w.byteLength); };
  const numbers = (i: number | undefined, each: number) => {
    const a = g.accessors?.[i!];
    if (!a) return null;
    const w = g.bufferViews[a.bufferView], part = view(a.bufferView).subarray(a.byteOffset ?? 0), d = new DataView(part.buffer, part.byteOffset, part.byteLength);
    const wide = ({ 5121: 1, 5123: 2, 5125: 4, 5126: 4 } as Record<number, number>)[a.componentType];
    if (!wide || (a.componentType !== 5126 && each > 1)) return null;
    const step = w.byteStride ?? wide * each, out = a.componentType === 5126 ? new Float32Array(a.count * each) : new Uint32Array(a.count);
    for (let n = 0; n < a.count; n++) for (let k = 0; k < each; k++) {
      const p = n * step + k * wide;
      out[n * each + k] = a.componentType === 5126 ? d.getFloat32(p, true) : wide === 4 ? d.getUint32(p, true) : wide === 2 ? d.getUint16(p, true) : d.getUint8(p);
    }
    return out;
  };
  const p = g.meshes?.[0]?.primitives?.[0], at = numbers(p?.attributes?.POSITION, 3) as Float32Array | null;
  if (!at || (p.mode ?? 4) !== 4) throw bad();
  const count = at.length / 3, faces = (numbers(p.indices, 1) as Uint32Array | null) ?? Uint32Array.from({ length: count }, (_, i) => i);
  if (faces.some((i) => i >= count)) throw bad();
  const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < at.length; i++) { low[i % 3] = Math.min(low[i % 3]!, at[i]!); high[i % 3] = Math.max(high[i % 3]!, at[i]!); }
  // In the middle, and as large as a ball of radius 1 allows.
  let far = 1e-9;
  for (let i = 0; i < at.length; i++) at[i]! -= (low[i % 3]! + high[i % 3]!) / 2;
  for (let i = 0; i < at.length; i += 3) far = Math.max(far, Math.hypot(at[i]!, at[i + 1]!, at[i + 2]!));
  for (let i = 0; i < at.length; i++) at[i]! /= far;
  const t = g.textures?.[g.materials?.[p.material]?.pbrMetallicRoughness?.baseColorTexture?.index], image = g.images?.[t?.source];
  return { at, out: numbers(p.attributes.NORMAL, 3) as Float32Array | null, uv: numbers(p.attributes.TEXCOORD_0, 2) as Float32Array | null, faces, skin: image?.bufferView === undefined ? null : readPng(view(image.bufferView)), size: [0, 1, 2].map((k) => high[k]! - low[k]!) as [number, number, number] };
}

/** `turn` goes around it and `tilt` looks down on it, both in degrees. Nothing around it is drawn: that part is transparent. */
export function look(s: Solid, turn = 30, tilt = 15, size = 512, fine = true): Skin {
  const big = fine ? size * 2 : size, n = s.at.length / 3, x = new Float32Array(n), y = new Float32Array(n), z = new Float32Array(n), light = new Float32Array(n);
  const [ca, sa, cb, sb] = [Math.cos((turn * Math.PI) / 180), Math.sin((turn * Math.PI) / 180), Math.cos((tilt * Math.PI) / 180), Math.sin((tilt * Math.PI) / 180)];
  const spin = (a: number, b: number, c: number) => { const r = a * ca - c * sa, d = a * sa + c * ca; return [r, b * cb - d * sb, b * sb + d * cb] as const; }; // right, up, towards the eye
  for (let i = 0; i < n; i++) {
    const [r, u, d] = spin(s.at[i * 3]!, s.at[i * 3 + 1]!, s.at[i * 3 + 2]!), k = (big * 0.47 * 3.35) / (3.5 - d); // the eye is 3.5 away, which shows a little depth
    x[i] = big / 2 + r * k; y[i] = big / 2 - u * k; z[i] = d;
    if (s.out) { const [nr, nu, nd] = spin(s.out[i * 3]!, s.out[i * 3 + 1]!, s.out[i * 3 + 2]!); light[i] = shade(nr, nu, nd); }
  }
  const depth = new Float32Array(big * big).fill(-Infinity), rgba = new Uint8Array(big * big * 4), skin = s.skin && s.uv ? s.skin : null;
  for (let f = 0; f + 2 < s.faces.length; f += 3) {
    const a = s.faces[f]!, b = s.faces[f + 1]!, c = s.faces[f + 2]!;
    const area = (x[b]! - x[a]!) * (y[c]! - y[a]!) - (x[c]! - x[a]!) * (y[b]! - y[a]!);
    if (!area) continue;
    let la = light[a]!, lb = light[b]!, lc = light[c]!;
    if (!s.out) { // flat: from the face itself, turned towards the eye
      const k = (i: number, j: number) => s.at[i * 3 + j]!, e = [0, 1, 2].map((j) => k(b, j) - k(a, j)), g = [0, 1, 2].map((j) => k(c, j) - k(a, j));
      const m = spin(e[1]! * g[2]! - e[2]! * g[1]!, e[2]! * g[0]! - e[0]! * g[2]!, e[0]! * g[1]! - e[1]! * g[0]!), h = (Math.hypot(...m) || 1) * (m[2] < 0 ? -1 : 1);
      la = lb = lc = shade(m[0] / h, m[1] / h, m[2] / h);
    }
    const x0 = Math.max(0, Math.ceil(Math.min(x[a]!, x[b]!, x[c]!) - 0.5)), x1 = Math.min(big - 1, Math.floor(Math.max(x[a]!, x[b]!, x[c]!) - 0.5));
    const y0 = Math.max(0, Math.ceil(Math.min(y[a]!, y[b]!, y[c]!) - 0.5)), y1 = Math.min(big - 1, Math.floor(Math.max(y[a]!, y[b]!, y[c]!) - 0.5));
    for (let py = y0; py <= y1; py++) for (let px = x0; px <= x1; px++) {
      const u = px + 0.5, w = py + 0.5;
      const wb = ((u - x[a]!) * (y[c]! - y[a]!) - (x[c]! - x[a]!) * (w - y[a]!)) / area, wc = ((x[b]! - x[a]!) * (w - y[a]!) - (u - x[a]!) * (y[b]! - y[a]!)) / area, wa = 1 - wb - wc;
      if (wa < 0 || wb < 0 || wc < 0) continue;
      const d = wa * z[a]! + wb * z[b]! + wc * z[c]!, o = py * big + px;
      if (d <= depth[o]!) continue;
      depth[o] = d;
      const l = Math.max(0, wa * la + wb * lb + wc * lc);
      let r = 200, g = 200, e = 205;
      if (skin) {
        const tu = wa * s.uv![a * 2]! + wb * s.uv![b * 2]! + wc * s.uv![c * 2]!, tv = wa * s.uv![a * 2 + 1]! + wb * s.uv![b * 2 + 1]! + wc * s.uv![c * 2 + 1]!;
        const sx = Math.min(skin.width - 1, Math.max(0, tu * skin.width - 0.5)), sy = Math.min(skin.height - 1, Math.max(0, tv * skin.height - 0.5)), ix = sx | 0, iy = sy | 0, fx = sx - ix, fy = sy - iy;
        const p00 = (iy * skin.width + ix) * 4, p10 = ix + 1 < skin.width ? p00 + 4 : p00, down = iy + 1 < skin.height ? skin.width * 4 : 0, t = skin.rgba;
        const k00 = (1 - fx) * (1 - fy), k10 = fx * (1 - fy), k01 = (1 - fx) * fy, k11 = fx * fy; // between four points of the texture
        r = t[p00]! * k00 + t[p10]! * k10 + t[p00 + down]! * k01 + t[p10 + down]! * k11;
        g = t[p00 + 1]! * k00 + t[p10 + 1]! * k10 + t[p00 + down + 1]! * k01 + t[p10 + down + 1]! * k11;
        e = t[p00 + 2]! * k00 + t[p10 + 2]! * k10 + t[p00 + down + 2]! * k01 + t[p10 + down + 2]! * k11;
      }
      rgba[o * 4] = Math.min(255, r * l); rgba[o * 4 + 1] = Math.min(255, g * l); rgba[o * 4 + 2] = Math.min(255, e * l); rgba[o * 4 + 3] = 255;
    }
  }
  if (!fine) return { width: size, height: size, rgba }; // while it is being turned
  // Four points become one, which smooths the edges.
  const out = new Uint8Array(size * size * 4);
  for (let py = 0; py < size; py++) for (let px = 0; px < size; px++) {
    let r = 0, g = 0, b = 0, hit = 0;
    for (const o of [py * 2 * big + px * 2, py * 2 * big + px * 2 + 1, (py * 2 + 1) * big + px * 2, (py * 2 + 1) * big + px * 2 + 1]) if (rgba[o * 4 + 3]) { r += rgba[o * 4]!; g += rgba[o * 4 + 1]!; b += rgba[o * 4 + 2]!; hit++; }
    if (hit) out.set([r / hit, g / hit, b / hit, (hit * 255) / 4], (py * size + px) * 4);
  }
  return { width: size, height: size, rgba: out };
}
/** Light from above and from the left, and some from everywhere. */
const shade = (r: number, u: number, d: number) => 0.45 + 0.75 * Math.max(0, -0.35 * r + 0.6 * u + 0.72 * d);
