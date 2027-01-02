/** Lets a chat model have pictures, clips and 3D models made, by the generators that are installed. */
import fs from "node:fs";
import path from "node:path";
import type { ToolContext, ToolDef, ToolResult } from "../types";
import { relTo, safeResolve } from "../util";

export type Kind = "picture" | "video" | "3D";
/** Makes it and returns the finished file in the gallery, with what is worth knowing about it. Its ending says what it really is. */
export type Make = (kind: Kind, prompt: string, from: string | undefined, signal: AbortSignal) => Promise<{ file: string; about: string }>;

/** `kinds` are those that are installed. Changing them changes what every chat begins with, so that only happens when a model is loaded. */
export function mediaTool(kinds: Kind[], make: Make): ToolDef {
  const can = kinds.map((k) => ({ picture: "a picture (.png)", video: "a clip of up to 5 seconds without sound (.webm)", "3D": "a 3D model with colours (.glb, for three.js GLTFLoader or Blender)" })[k]);
  let queue: Promise<unknown> = Promise.resolve();
  return {
    name: "make_media",
    description: `Make ${can.join(", or ")} on this computer and save it in the project. It takes minutes, so use it when the user asks for such a thing or the project really needs it; draw icons, shapes and simple graphics in code (SVG, canvas) instead.`,
    kind: "write",
    parameters: { type: "object", properties: {
      kind: { type: "string", enum: kinds },
      prompt: { type: "string", description: `What it shows, in detail: subject, style, colours, background.${kinds.includes("picture") || kinds.includes("video") ? ' Add a size such as 1280x720, or "portrait" or "wide".' : ""}${kinds.includes("3D") ? " For 3D: one object." : ""}` },
      path: { type: "string", description: "Where to save it in the project" },
      from: { type: "string", description: `A png or jpg in the project to start from${kinds.includes("3D") && !kinds.includes("picture") ? " (needed for 3D)" : " (optional)"}` },
    }, required: ["kind", "prompt", "path"] },
    async run(args: any, ctx: ToolContext): Promise<ToolResult> {
      const no = (output: string): ToolResult => ({ ok: false, output });
      const kind = kinds.find((k) => k.toLowerCase() === String(args.kind).toLowerCase()), prompt = String(args.prompt ?? "").trim();
      if (!kind) return no(`kind must be one of: ${kinds.join(", ")}`);
      if (!prompt) return no("make_media requires `prompt`");
      if (!args.path) return no("make_media requires `path`");
      if (ctx.mayWrite) return no("The other agents are still using the model, so nothing can be made now. Write the code as if the file were there, and name the file and what it shows in your report.");
      let to: string, given: string | undefined;
      try {
        to = safeResolve(ctx.root, String(args.path));
        if (fs.existsSync(to) && fs.statSync(to).isDirectory()) return no(`${args.path} is a folder; name the file as well`);
        if (args.from) {
          const f = safeResolve(ctx.root, String(args.from), { mustExist: true }), type = { png: "png", jpg: "jpeg", jpeg: "jpeg" }[path.extname(f).slice(1).toLowerCase()];
          if (!type) return no("`from` must be a png or jpg");
          if (fs.statSync(f).size > 20_000_000) return no("`from` is larger than 20 MB");
          given = `data:image/${type};base64,${fs.readFileSync(f).toString("base64")}`;
        }
      } catch (e: any) { return no(e.message); }
      // One at a time: each has the graphics card for itself.
      const mine = queue.then(() => { if (ctx.signal.aborted) throw new Error("Stopped."); return make(kind, prompt, given, ctx.signal); });
      queue = mine.catch(() => {});
      try {
        const r = await mine, real = path.extname(r.file);
        if (path.extname(to).toLowerCase() !== real) to = safeResolve(ctx.root, to.slice(0, to.length - path.extname(to).length) + real);
        const old = fs.existsSync(to) ? fs.readFileSync(to) : null;
        ctx.recordEdit?.(to, old);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(r.file, to);
        ctx.markRepoDirty();
        const name = relTo(ctx.root, to), look = kind === "picture" && ctx.cfg.vision;
        return { ok: true, output: `Saved ${name}: ${r.about}. The user sees it.${look ? " It is attached for you to check." : " You cannot see it, so do not describe details you did not ask for."}`, meta: look ? { image: name } : undefined };
      } catch (e: any) { return no(e.message); }
    },
  };
}
