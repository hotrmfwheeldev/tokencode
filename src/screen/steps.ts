/**
 * Steps of screen control as plain sentences: `type "green tea" into "Search"`. Small models plan a whole task at once in
 * this form, but with an object per step they stopped after the first. Everything is understood before anything is done,
 * and sentences are read generously, as another reply costs far more than a few rules here.
 */
import type { Step } from "./index";

const KEY = /^(ctrl|control|shift|alt|win|windows|enter|return|esc|escape|tab|space|backspace|delete|del|insert|home|end|pageup|pagedown|left|up|right|down|plus|minus|menu|printscreen|f([1-9]|1\d|2[0-4])|.)$/;
const SHORT: Record<string, string> = { "select all": "ctrl+a", copy: "ctrl+c", paste: "ctrl+v", cut: "ctrl+x", save: "ctrl+s", undo: "ctrl+z", redo: "ctrl+y", "go back": "alt+left", refresh: "f5", reload: "f5", "scroll to the top": "ctrl+home", "scroll to top": "ctrl+home", "scroll to the bottom": "ctrl+end", "scroll to bottom": "ctrl+end", "close the window": "alt+f4", "close window": "alt+f4", "new tab": "ctrl+t", "open a new tab": "ctrl+t", "open new tab": "ctrl+t", "close the tab": "ctrl+w", "close tab": "ctrl+w", "maximize the window": "win+up", "maximize window": "win+up" };
const URL_LIKE = /^(https?:\/\/\S+|(localhost|(?!.*\.(exe|lnk|txt|docx?|xlsx?|pptx?|pdf|png|jpe?g|html?|md|json|csv|zip|mp4|msi|bat)$)[a-z0-9-]+(\.[a-z0-9-]+)+)(:\d+)?(\/\S*)?)$/i;
const TIMES = /\s+(?:x\s*(\d{1,3})|(\d{1,3})\s*(?:x|times))$/i;
const Q = `["“”']`;

/** "Ctrl + S", "the enter key", "Control-S" */
function keysOf(text: string): string | null {
  const t = text.trim().toLowerCase().replace(/^the\s+/, "").replace(/\s+keys?$/, "").replace(/\bpage (up|down)\b/g, "page$1").replace(/\b(up|down|left|right) arrow\b|\barrow (up|down|left|right)\b/g, "$1$2").replace(/\bspace ?bar\b/g, "space").replace(/\s*\+\s*/g, "+").replace(/\b(ctrl|control|shift|alt|win|windows)[- ](?=\S)/g, "$1+");
  const parts = t.split("+");
  return t && parts.every((p) => KEY.test(p)) ? parts.map((p) => (p === "windows" ? "win" : p === "control" ? "ctrl" : p)).join("+") : null;
}
/** What to click or type into: "Name", [12], 12 or 300,450 */
function target(text: string): Pick<Step, "id" | "x" | "y" | "name"> | null {
  let t = text.trim();
  for (let i = 0; i < 3; i++) t = t.replace(/^(on|at|in|into|the)\s+/i, "");
  if (!/["“]/.test(t)) t = t.replace(/\s+(to\s+(close|open|go|start|play|submit|search|save|confirm|continue|begin)\b.*|(from|in|at|on)\s+the\s+.*)$/i, "").trim();
  const id = t.match(/^(?:id\s*|control\s*|#)?\[?(\d{1,4})\]?$/i) ?? t.match(/^(?:id|control|button|link|field|element)\s*\[?(\d{1,4})\]?$/i) ?? t.match(/^[^"“']*\[(\d{1,4})\]/), at = t.match(/^(?:x\s*[:=]?\s*)?\(?(\d+(?:\.\d+)?)\s*,\s*(?:y\s*[:=]?\s*)?(\d+(?:\.\d+)?)\)?$/i);
  if (at) return { x: +at[1]!, y: +at[2]! };
  if (id) return { id: +id[1]! };
  if (/^(first|second|third|last|next|any)\s+\w+$/i.test(t)) return null; // no control is called that
  const quoted = t.match(new RegExp(`${Q}([^"“”]+)${Q}`))?.[1];
  const name = (quoted ?? t.replace(/\s+(button|link|tab|icon|field|box|input|bar|check ?box|menu|menu item|option|item|result|control)$/i, "")).trim();
  return name ? { name } : null;
}
const unescape = (s: string) => s.replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\(["'])/g, "$1");

/** One sentence. null: not understood. An empty list: nothing to do, such as "look at the screen", as that happens anyway. */
export function readStep(line: string): Step[] | null {
  let s = line.trim().replace(/^(\d+[.)]|[-*•])\s+/, "").replace(/^(then|and|now|finally|next),?\s+/i, "").trim(), m: RegExpMatchArray | null;
  if (!/^(type|write|fill)/i.test(s)) s = s.replace(/[.;]$/, "");
  const low = s.toLowerCase(), keys = SHORT[low];
  if (keys) return [{ do: "key", keys }];
  if (/^(look|see|take a (screenshot|picture)|screenshot|verify|observe)\b|^check\s+(that|if|whether|the (screen|page|result))/i.test(s)) return [];
  if ((m = s.match(/^wait\s+(?:for\s+)?(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|seconds?)?$/i))) return [{ do: "wait", ms: /^ms|^milli/i.test(m[2] ?? "") ? +m[1]! : +m[1]! < 60 ? +m[1]! * 1000 : +m[1]! }];
  if ((m = s.match(/^wait(?:_for)?(?:\s+(?:for|until)\s+([\s\S]+))?$/i))) {
    const quoted = m[1]?.match(new RegExp(`^(?:the\\s+|text\\s+)*${Q}([\\s\\S]+?)${Q}`))?.[1];
    return [quoted ? { do: "wait_for", text: quoted } : { do: "wait", ms: 600 }]; // "the page to load": what is named next is waited for
  }
  if ((m = s.match(/^(?:clear|empty)\s+(.+)$/i))) { const t = target(m[1]!); return t && [{ do: "type", text: "", clear: true, ...t }]; }
  if ((m = s.match(/^(?:fill(?:\s+in)?|set|replace)\s+(.+?)\s+(?:with|to)\s+["“']([\s\S]*)["”']$/i))) { const t = target(m[1]!); return t && [{ do: "type", text: unescape(m[2]!), clear: true, ...t }]; }
  if ((m = s.match(/^(?:type|write|enter|input|paste|fill(?:\s+in)?)\s+([\s\S]+)$/i)) && !(/^enter/i.test(s) && !/["“']|\s(in|into)\s/i.test(m[1]!))) {
    let rest = m[1]!, enter = false;
    rest = rest.replace(/["”']?[,.]?\s*(?:,|and|then)\s+(?:then\s+)?(?:press|hit)\s+(?:the\s+)?(?:enter|return)(?:\s+key)?\.?$/i, (all) => { enter = true; return /^["”']/.test(all) ? all[0]! : ""; });
    const into = rest.match(/^(?:the text\s+)?["“']([\s\S]*)["”']\s+(?:into|in|to|on|at)\s+([\s\S]+)$/i) ?? rest.match(/^(?:the text\s+)?([^"“]+?)\s+into\s+([\s\S]+)$/i), alone = rest.match(/^(?:the text\s+)?["“']([\s\S]*)["”']\.?$/);
    const text = unescape(into?.[1] ?? alone?.[1] ?? rest) + (enter ? "\n" : "");
    if (!into) return [{ do: "type", text }];
    const t = target(into[2]!);
    return t && [{ do: "type", text, ...t }];
  }
  if ((m = s.match(/^(?:scroll)(?:\s+(up|down|left|right))?(?:\s+(?:by\s+)?(\d+))?(?:\s*(?:times|notches|steps|lines|pages?))?(?:\s+(?:in|on|at)\s+(.+))?$/i))) {
    const way = (m[1] ?? "down").toLowerCase(), n = Math.min(30, +(m[2] ?? 5)), t = m[3] ? target(m[3]) : null;
    return [{ do: "scroll", amount: way === "down" || way === "left" ? -n : n, ...(way === "left" || way === "right" ? { axis: "x" } : {}), ...(t && !t.name ? t : {}) }];
  }
  if ((m = s.match(/^drag\s+(?:from\s+)?(.+?)\s+to\s+(.+)$/i))) { const a = target(m[1]!), b = target(m[2]!); return a?.x !== undefined && b?.x !== undefined ? [{ do: "drag", x: a.x, y: a.y, to_x: b.x, to_y: b.y }] : null; }
  if ((m = s.match(/^(?:move|hover)(?:\s+the mouse)?(?:\s+(?:over|to|on))?\s+(.+)$/i))) { const t = target(m[1]!); return t && [{ do: "move", ...t }]; }
  if ((m = s.match(/^(?:switch(?:\s+back)?\s+to|focus(?:\s+on)?|activate|bring up)\s+(.+)$/i))) return [{ do: "focus", window: target(m[1]!)?.name?.replace(/\s+window$/i, "") ?? m[1]! }];
  if ((m = s.match(/^(?:open|go to|visit|navigate to|launch|start|run)\s+(.+?)(?:\s+(?:in|with|using)\s+(?:the\s+)?(.+?)(?:\s+browser)?)?$/i))) {
    const strip = (x: string) => x.trim().replace(new RegExp(`^${Q}|${Q}$`, "g"), "").trim(), what = strip(m[1]!.replace(/^(the\s+)?(website|page|site|url|app|program)\s+/i, "")), by = m[2] && strip(m[2]);
    if (URL_LIKE.test(what) && (by || !/\.[A-Z]{2,4}$/.test(what))) return [{ do: "open", url: what, ...(by ? { app: by } : {}) }];
    return /^(open|launch|start|run)/i.test(s) ? [{ do: "open", app: by ? strip(s.replace(/^\w+\s+/, "")) : what.replace(/^the\s+/i, "") }] : null;
  }
  const mods = s.match(/\b(?:with|holding|while holding)\s+((?:ctrl|shift|alt)(?:\+(?:ctrl|shift|alt))*)(?:\s+held)?$/i)?.[1]?.toLowerCase() ?? s.match(/^((?:ctrl|shift|alt)(?:\+(?:ctrl|shift|alt))*)\+click\b/i)?.[1]?.toLowerCase();
  if (mods) s = s.replace(/\s+\b(?:with|holding|while holding)\s+(?:ctrl|shift|alt)\S*(?:\s+held)?$/i, "").replace(/^(?:ctrl|shift|alt)\S*?\+click\b/i, "click");
  if ((m = s.match(/^(?:hold(?:\s+down)?|press(?:\s+and\s+hold)?|keep pressing)\s+(.+?)\s+(?:down\s+)?for\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|seconds?)$/i))) {
    const k = keysOf(m[1]!.replace(new RegExp(Q, "g"), ""));
    return k ? [{ do: "key", keys: k, hold: Math.round(/^m/i.test(m[3]!) ? +m[2]! : +m[2]! * 1000) }] : null;
  }
  if ((m = s.match(/^(?:press|hit|use|send|enter$|return$|tab$|escape$)\s*([\s\S]*)$/i))) {
    const times = m[1]!.match(TIMES), list = (m[1] ? m[1].replace(TIMES, "") : s).replace(new RegExp(Q, "g"), "").replace(/\s+to\s+[a-z].*$/i, "").split(/\s*,\s*(?:and\s+|then\s+)*|\s+(?:and then|then|and)\s+(?:press\s+)?/i).map(keysOf);
    if (list.every(Boolean)) return list.map((k) => ({ do: "key", keys: k!, ...(times ? { times: +(times[1] ?? times[2])! } : {}) }));
  }
  if ((m = s.match(/^(double|right|middle|left|triple)?[- ]?(?:click|tap|press|select|choose|hit|tick|check|uncheck|pick|open)\b\s*([\s\S]*)$/i))) {
    const kind = m[1]?.toLowerCase(), times = m[2]!.match(TIMES), t = target(m[2]!.replace(TIMES, ""));
    return t && [{ do: "click", ...t, ...(kind === "right" || kind === "middle" ? { button: kind } : kind === "double" ? { count: 2 } : kind === "triple" ? { count: 3 } : times ? { count: +(times[1] ?? times[2])! } : {}), ...(mods ? { mods } : {}) }];
  }
  return null;
}

/** "click A" and "press enter" in one sentence, if no quotes are in the way. */
function parts(line: string): string[] {
  const s = line.trim();
  if (s.includes("\n") || /^(type|write|fill|enter|input|paste)\b/i.test(s)) return [s];
  const said: string[] = []; // words in quotes are names, also with "and" in them
  return s.replace(/"[^"]*"|“[^”]*”/g, (q) => `\u0000${said.push(q) - 1}\u0000`).split(/(?:,\s*then|,\s*and then|;\s*|,\s*and|\s+and then|\s+then|\s+and)\s+(?=(?:open|click|double|right|press|type|write|wait|scroll|switch)\b)/i).map((p) => p.replace(/\u0000(\d+)\u0000/g, (_, n) => said[+n]!));
}

/** All steps, or what is wrong with them. Objects are still understood, as chats from before have them. */
export function readSteps(given: unknown): { steps: Step[] } | { error: string } {
  let list: unknown = given;
  if (typeof list === "string") { try { list = JSON.parse(list); } catch { list = (list as string).split("\n").filter((l) => l.trim()); } }
  if (typeof list === "string") list = [list];
  if (!Array.isArray(list)) return { error: "" };
  const steps: Step[] = [];
  for (const x of list.slice(0, 60)) {
    if (x && typeof x === "object" && typeof (x as Step).do === "string" && /^\w+$/.test((x as Step).do)) { steps.push(x as Step); continue; }
    const text = typeof x === "string" ? x : String((x as any)?.do ?? (x as any)?.step ?? "");
    for (const p of parts(text)) {
      const r = readStep(p);
      if (!r) return { error: `Nothing was done: the step ${JSON.stringify(p.slice(0, 120))} is not clear. Write steps like: open https://shop.com in firefox | click "Sign in" | click [12] | click at 300,450 | type "text" into "Search" | press ctrl+s | scroll down 5 | switch to "Notepad" | wait for "Done"` };
      steps.push(...r);
    }
  }
  return { steps };
}
