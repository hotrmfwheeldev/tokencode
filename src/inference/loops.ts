/** Small models, above all in 1 or 2 bits, can get stuck writing the same thing until the limit. This notices it early. */
const WINDOW = 5000;

/** `careful` is for replies and files, where repeated lines can be meant. */
export function stuck(text: string, careful = false): boolean {
  const t = text.slice(-WINDOW), end = t.slice(-40);
  if (t.length < 600) return false;
  const before = t.lastIndexOf(end, t.length - 41), p = t.length - 40 - before;
  if (before >= 0 && /\p{L}{2}/u.test(t.slice(-p))) {
    let n = 0;
    while (n + p < t.length && t[t.length - 1 - n] === t[t.length - 1 - n - p]) n++;
    if (n >= (careful ? 4000 : 600) && n / p >= (careful ? 30 : 6)) return true;
  }
  if (careful) return false;
  const lines = t.split("\n").map((l) => l.trim()).filter(Boolean).slice(1, -1).slice(-60); // the same few thoughts in turn
  return lines.length >= 40 && new Set(lines).size <= 6;
}

/** Looks only now and then, as text comes in small pieces. */
export class LoopWatch {
  private text = "";
  private since = 0;
  constructor(private careful = false) {}
  add(piece: string): boolean {
    this.text = (this.text + piece).slice(-WINDOW);
    if ((this.since += piece.length) < 200) return false;
    this.since = 0;
    return stuck(this.text, this.careful);
  }
}

/** What to change when a model got stuck: first discourage repeating, then also skip the thinking. */
export const LOOSER: Record<string, unknown>[] = [
  { temperature: 1, min_p: 0.01, presence_penalty: 1.5 },
  { temperature: 1, min_p: 0.01, presence_penalty: 1.5, chat_template_kwargs: { preserve_thinking: true, enable_thinking: false } },
];
