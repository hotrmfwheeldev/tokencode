/**
 * rough_cut: cuts footage without a timeline. ffmpeg finds the silences, and the result is a Final Cut
 * XML that Premiere Pro and DaVinci Resolve import as an editable sequence. The footage is not changed.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ToolDef } from "../types";
import { relTo, safeResolve } from "../util";

export interface Media { file: string; duration: number; fps: number; timebase: number; ntsc: boolean; width: number; height: number; channels: number; rate: number; variable: boolean }
export interface Part { file: string; start: number; end: number }

function exec(cmd: string, args: string[], signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { signal, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", (e: any) => reject(new Error(e.code === "ENOENT" ? `${cmd} is not installed. On Windows: winget install Gyan.FFmpeg, then restart tokencode` : e.message)));
    p.on("close", (code) => (code === 0 ? resolve(out + err) : reject(new Error(`${cmd} failed: ${err.trim().split("\n").slice(-3).join(" ")}`))));
  });
}

async function probe(file: string, signal: AbortSignal): Promise<Media> {
  const text = await exec("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type,r_frame_rate,avg_frame_rate,width,height,channels,sample_rate:stream_disposition=attached_pic", "-of", "json", file], signal);
  const j = JSON.parse(text.slice(text.indexOf("{")));
  const v = j.streams.find((s: any) => s.codec_type === "video" && !s.disposition?.attached_pic), a = j.streams.find((s: any) => s.codec_type === "audio");
  if (!v) throw new Error(`${path.basename(file)} has no video`);
  const ratio = (s: string) => { const [n, d] = s.split("/").map(Number); return d ? n! / d : 0; };
  const avg = ratio(v.avg_frame_rate), raw = ratio(v.r_frame_rate);
  const fps = avg || raw || 25, timebase = Math.round(fps);
  const ntsc = Math.abs(fps - (timebase * 1000) / 1001) < Math.abs(fps - timebase);
  return { file, duration: Number(j.format.duration) || 0, timebase, ntsc, fps: ntsc ? (timebase * 1000) / 1001 : timebase, width: v.width, height: v.height, channels: Math.min(2, a?.channels ?? 0), rate: Number(a?.sample_rate) || 48000, variable: Math.abs(avg - raw) > 0.05 * raw };
}

/** The stretches with sound in them, from ffmpeg's silencedetect report. */
export function speech(report: string, start: number, end: number, pad: number): [number, number][] {
  const out: [number, number][] = [];
  let at = start;
  const add = (from: number, to: number) => {
    const a = Math.max(start, from), b = Math.min(end, to), last = out.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else if (b - a > 0.15) out.push([a, b]);
  };
  let open = false;
  for (const m of report.matchAll(/silence_(start|end): (-?[\d.]+)/g)) {
    const t = Number(m[2]);
    if (m[1] === "start") { if (t > at) add(at === start ? at : at - pad, t + pad); open = true; }
    else { at = Math.max(start, t); open = false; }
  }
  if (!open && end > at) add(at === start ? at : at - pad, end);
  return out;
}

const xml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
export function fileUrl(file: string): string {
  const parts = file.replaceAll("\\", "/").replace(/^\//, "").split("/").map(encodeURIComponent);
  return `file://localhost/${parts.join("/")}`; // C: becomes C%3A, as Premiere writes it
}

export function timeline(name: string, parts: Part[], media: Map<string, Media>): string {
  const seq = media.get(parts[0]!.file)!;
  const rate = (m: Media) => `<rate><timebase>${m.timebase}</timebase><ntsc>${m.ntsc ? "TRUE" : "FALSE"}</ntsc></rate>`;
  const ids = new Map([...media.keys()].map((f, i) => [f, `file-${i + 1}`]));
  const defined = new Set<string>();
  const fileTag = (m: Media) => {
    const id = ids.get(m.file)!;
    if (defined.has(id)) return `<file id="${id}"/>`;
    defined.add(id);
    const audio = m.channels ? `<audio><samplecharacteristics><depth>16</depth><samplerate>${m.rate}</samplerate></samplecharacteristics><channelcount>${m.channels}</channelcount></audio>` : "";
    return `<file id="${id}"><name>${xml(path.basename(m.file))}</name><pathurl>${xml(fileUrl(m.file))}</pathurl>${rate(m)}<duration>${Math.round(m.duration * m.fps)}</duration><media><video><samplecharacteristics>${rate(m)}<width>${m.width}</width><height>${m.height}</height></samplecharacteristics></video>${audio}</media></file>`;
  };
  let at = 0;
  const cuts = parts.map((p, i) => {
    const m = media.get(p.file)!;
    const from = Math.round(p.start * m.fps), to = Math.max(from + 1, Math.round(p.end * m.fps));
    const length = Math.max(1, Math.round(((to - from) / m.fps) * seq.fps));
    const cut = { m, from, to, start: at, end: (at += length), n: i + 1 };
    return cut;
  });
  const tracks = Math.max(0, ...cuts.map((c) => c.m.channels));
  const item = (c: (typeof cuts)[number], track: number) => {
    const id = (t: number) => `clip-${c.n}-${t}`;
    const links = Array.from({ length: c.m.channels + 1 }, (_, t) => `<link><linkclipref>${id(t)}</linkclipref><mediatype>${t ? "audio" : "video"}</mediatype><trackindex>${t || 1}</trackindex><clipindex>${t ? cuts.filter((x) => x.n <= c.n && x.m.channels >= t).length : c.n}</clipindex></link>`).join("");
    return `<clipitem id="${id(track)}"><name>${xml(path.basename(c.m.file))}</name><enabled>TRUE</enabled><duration>${Math.round(c.m.duration * c.m.fps)}</duration>${rate(c.m)}<start>${c.start}</start><end>${c.end}</end><in>${c.from}</in><out>${c.to}</out>${fileTag(c.m)}${track ? `<sourcetrack><mediatype>audio</mediatype><trackindex>${track}</trackindex></sourcetrack>` : ""}${links}</clipitem>`;
  };
  const video = cuts.map((c) => item(c, 0)).join("\n");
  const audio = Array.from({ length: tracks }, (_, t) => `<track>${cuts.filter((c) => c.m.channels > t).map((c) => item(c, t + 1)).join("\n")}<outputchannelindex>${t + 1}</outputchannelindex></track>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE xmeml>
<xmeml version="4"><sequence id="sequence-1"><name>${xml(name)}</name><duration>${at}</duration>${rate(seq)}<media>
<video><format><samplecharacteristics>${rate(seq)}<width>${seq.width}</width><height>${seq.height}</height><pixelaspectratio>square</pixelaspectratio></samplecharacteristics></format><track>
${video}
</track></video>
<audio><numOutputChannels>2</numOutputChannels><format><samplecharacteristics><depth>16</depth><samplerate>${seq.rate}</samplerate></samplecharacteristics></format>
${audio}
</audio></media></sequence></xmeml>
`;
}

export const roughCutTool: ToolDef = {
  name: "rough_cut",
  description:
    "Cut video in seconds without opening an editor: joins clips in order, keeps only the parts you name, and can remove silences. Writes a timeline (.xml) that Premiere Pro or DaVinci Resolve opens as an editable sequence, and an .mp4 if render is true. The footage must be inside the project folder and is never changed. Use this before clicking in a video editor. To open it in Premiere: focus Premiere with a project open, press ctrl+i, type the full path, press enter.",
  kind: "write",
  parameters: {
    type: "object",
    properties: {
      clips: { type: "array", items: { type: "object", properties: { path: { type: "string" }, start: { type: "number", description: "seconds" }, end: { type: "number", description: "seconds" } }, required: ["path"] } },
      remove_silence: { type: "boolean" },
      silence_db: { type: "number", description: "Quieter than this is silence (default -35)." },
      min_silence: { type: "number", description: "Shortest silence to cut, in seconds (default 0.5)." },
      render: { type: "boolean" },
      name: { type: "string", description: "Name of the result (default rough-cut)." },
    },
    required: ["clips"],
  },
  async run(args: any, ctx) {
    try {
      if (!Array.isArray(args.clips) || !args.clips.length) return { ok: false, output: "rough_cut requires `clips`" };
      const root = fs.realpathSync(ctx.root), media = new Map<string, Media>(), parts: Part[] = [];
      let before = 0;
      const db = Math.min(-5, Math.max(-90, Number(args.silence_db ?? -35) || -35)), min = Math.min(10, Math.max(0.1, Number(args.min_silence ?? 0.5) || 0.5));
      for (const c of args.clips) {
        const file = safeResolve(ctx.root, String(c.path), { mustExist: true });
        if (!media.has(file)) media.set(file, await probe(file, ctx.signal));
        const m = media.get(file)!;
        const start = Math.max(0, Number(c.start ?? 0)), end = Math.min(m.duration, Number(c.end ?? m.duration));
        if (!(end > start)) return { ok: false, output: `${c.path}: end must be after start, and the clip is ${m.duration.toFixed(1)} s long` };
        before += end - start;
        if (args.remove_silence === true && m.channels) {
          const report = await exec("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-map", "0:a:0", "-af", `silencedetect=noise=${db}dB:d=${min}`, "-f", "null", "-"], ctx.signal);
          for (const [a, b] of speech(report, start, end, 0.1)) parts.push({ file, start: a, end: b });
        } else parts.push({ file, start, end });
      }
      if (!parts.length) return { ok: false, output: `everything was quieter than ${db} dB, so nothing would be left. Try a lower silence_db` };
      const name = String(args.name ?? "rough-cut").replace(/[^\w -]/g, "").trim() || "rough-cut";
      let out = "";
      for (let i = 1; !out; i++) { // never replace an earlier cut
        const base = safeResolve(ctx.root, `${name}${i > 1 ? `-${i}` : ""}`);
        if (!fs.existsSync(`${base}.xml`) && !fs.existsSync(`${base}.mp4`)) out = base;
      }
      ctx.recordEdit?.(`${out}.xml`, null);
      fs.writeFileSync(`${out}.xml`, timeline(path.basename(out), parts, media));
      const after = parts.reduce((n, p) => n + p.end - p.start, 0);
      const lines = [`${relTo(root, out)}.xml: ${parts.length} cuts, ${before.toFixed(1)} s down to ${after.toFixed(1)} s`, `Full path: ${out}.xml`];
      const odd = [...media.values()].filter((m) => m.variable);
      if (odd.length) lines.push(`Warning: ${odd.map((m) => path.basename(m.file)).join(", ")} has a variable frame rate (common for phones), so sound may drift in an editor.`);
      if (args.render === true) {
        const files = [...media.keys()], first = media.get(parts[0]!.file)!, sound = files.every((f) => media.get(f)!.channels);
        const chain = parts.map((p, i) => {
          const n = files.indexOf(p.file);
          return `[${n}:v:0]trim=${p.start}:${p.end},setpts=PTS-STARTPTS,scale=${first.width}:${first.height}:force_original_aspect_ratio=decrease,pad=${first.width}:${first.height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${first.fps}[v${i}];` +
            (sound ? `[${n}:a:0]atrim=${p.start}:${p.end},asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo[a${i}];` : "");
        }).join("") + parts.map((_, i) => `[v${i}]${sound ? `[a${i}]` : ""}`).join("") + `concat=n=${parts.length}:v=1:a=${sound ? 1 : 0}[v]${sound ? "[a]" : ""}`;
        // A file, because hundreds of cuts are longer than Windows allows on a command line.
        const script = `${out}.filter.txt`;
        fs.writeFileSync(script, chain);
        try {
          await exec("ffmpeg", ["-hide_banner", "-v", "error", "-n", ...files.flatMap((f) => ["-i", f]), "-filter_complex_script", script, "-map", "[v]", ...(sound ? ["-map", "[a]"] : []), "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", `${out}.mp4`], ctx.signal);
        } finally { fs.rmSync(script, { force: true }); }
        lines.push(`${relTo(root, out)}.mp4: rendered${sound ? "" : " without sound, because a clip has none"}`);
      }
      ctx.markRepoDirty();
      return { ok: true, output: lines.join("\n") };
    } catch (e: any) {
      return { ok: false, output: ctx.signal.aborted ? "cancelled" : e.message };
    }
  },
};
