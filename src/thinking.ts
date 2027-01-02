/** How long the model thinks before it writes. Each model offers only the levels it can really do. */
export const LEVELS = ["off", "very low", "low", "medium", "high", "extra high", "ultra"] as const;
export type Level = (typeof LEVELS)[number];
/** What a model can do about thinking, as its chat template says. */
export interface Thinks { /** the efforts it was trained with, if any */ efforts: string[]; /** it can answer without thinking */ off: boolean }

export const ABOUT: Record<Level, string> = {
  off: "Writes at once. Quickest, for small changes",
  "very low": "A few sentences of thinking",
  low: "Short thinking",
  medium: "The usual for this model",
  high: "Plans before it writes",
  "extra high": "Thinks as long as it can. For hard problems",
  ultra: "Extra high, then it checks its own work again",
};
/** Most tokens of thinking per step. The model is then told to act. */
const MOST: Partial<Record<Level, number>> = { "very low": 160, low: 1000 };
export const ENOUGH = "\n\nThat is enough thinking. I act now.\n";
/** Where "ultra" makes the model look at its work again. */
export const CHECK = "Before you finish, check your own work like a strict reviewer who wants to find mistakes. Read the changed files again. Look for what the request asked for and is missing, for bugs, and for cases that were forgotten. Run the project's tests or build if it has them. Fix what you find. If everything is right, say in one or two sentences what was done.";

/** From llama.cpp's answer to /props. null: this model does not think, or the engine does not say. */
export function thinksOf(props: any): Thinks | null {
  const template = typeof props?.chat_template === "string" ? props.chat_template : "", levels = props?.chat_template_caps?.reasoning_effort_levels;
  const efforts = Array.isArray(levels) ? levels.filter((l): l is string => typeof l === "string") : [], off = /enable_thinking/.test(template);
  return efforts.length || off ? { efforts, off } : null;
}
const longest = (t: Thinks) => ["xhigh", "max"].find((e) => t.efforts.includes(e));
export const levelsOf = (t: Thinks | null): Level[] =>
  !t ? [] : LEVELS.filter((l) => (l === "off" ? t.off : l === "medium" ? t.efforts.includes("medium") : l === "extra high" ? !!longest(t) : true));
/** What the model does when nothing was chosen. */
export const usualLevel = (t: Thinks): Level => (t.efforts.includes("medium") ? "medium" : "high");

/**
 * Between two steps on the screen: there is little to think about, and it would be most of the time. Only the limit changes
 * and never the effort, as some templates write that at the top of the chat, which would then be read again.
 */
export function briefly(t: Thinks | null | undefined, level: Level | null | undefined, most: number): Record<string, unknown> {
  const as = thinkingFields(t, level);
  if (!t || level === "off" || ((as.thinking_budget_tokens as number) ?? Infinity) <= most) return as;
  return { ...as, thinking_budget_tokens: most, reasoning_budget_message: ENOUGH };
}

/** The fields of a request for a level. */
export function thinkingFields(t: Thinks | null | undefined, level: Level | null | undefined): Record<string, unknown> {
  if (!t || !level || !levelsOf(t).includes(level)) return {};
  if (level === "off") return { reasoning_effort: "none" };
  const has = (...names: string[]) => names.find((n) => t.efforts.includes(n));
  const effort = level === "very low" ? has("minimal", "low") : level === "extra high" || level === "ultra" ? longest(t) ?? has("high") : has(level);
  // A model that knows a low effort is trusted with it
  const most = level === "low" && effort ? undefined : MOST[level];
  return { ...(effort ? { reasoning_effort: effort } : {}), ...(most ? { thinking_budget_tokens: most, reasoning_budget_message: ENOUGH } : {}) };
}
