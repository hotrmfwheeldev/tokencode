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
  high: "Plans before it writes, and tests its work",
  "extra high": "Thinks long, then looks for mistakes with fresh eyes",
  ultra: "Extra high, and looks at its fixes once more",
};
/** Most tokens of thinking per step. The model is then told to act. */
const MOST: Partial<Record<Level, number>> = { "very low": 160, low: 1000 };
export const ENOUGH = "\n\nThat is enough thinking. I act now.\n";
/** At "extra high": files were changed and nothing was run since. */
export const RUN_IT = "You have not run anything since your last change. Run it or its tests now and read the real output. If nothing in this project can be run, read the changed files once more instead. Fix what is wrong, then finish.";
/** For an essay or a question about something real, at the high levels. */
export const LOOK_UP = "The message above is not about the project, so read no project files and save none. If it is about something real (a person, game, place, product, event, number), look the facts up first: two or three search_web calls in one response, then read_page on the best results. Then write the full answer directly in your reply, with what you found. For pure fiction or a joke, write at once.";
/** 0 to 3: how much the chosen level asks the model to work with its tools instead of from memory. */
export const thorough = (c: { thinks: Thinks | null; thinking: Level | null }): number => {
  const level = c.thinking ?? (c.thinks ? usualLevel(c.thinks) : null);
  return !c.thinks || !level || !levelsOf(c.thinks).includes(level) ? 0 : Math.max(0, ["high", "extra high", "ultra"].indexOf(level) + 1);
};
/** Steps to take, as small models follow a list and skip advice. */
export const useTools = (level: number, web: boolean): string => level < 2
  ? `Use your tools rather than your memory. Read the files this touches before you write.${web ? " If you are not certain how a library, command or API works, or what an error means, call search_web and then read_page on the best result." : ""} After a change, run it or its tests.`
  : ["Work in this order, with tools at every step and not from memory:", "1. Find and read every file this touches: search_code, outline, read_file, several calls in one response.",
    ...(web ? ["2. Look up what you build on: search_web for the library, API, error message or facts, several searches in one response, then read_page on the best one or two. Skip this only for a trivial change."] : []),
    `${web ? 3 : 2}. Make the change with edit_file.`, `${web ? 4 : 3}. Run it or its tests with run_shell, read the real output, and fix what is wrong until it works.`].join("\n");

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

/**
 * Most tokens of thinking in the next step of a coding task, or undefined for as many as the level allows. What to do is thought out before the first
 * change and after an error. In between, a model mostly goes through its plan once more: in Modulator's trial a quarter of all thinking, with the same tasks solved.
 */
export function routine(level: number, s: { /** files were changed */ begun: boolean; /** nothing failed, and there was nothing to point out */ calm: boolean; /** the last check passed, and nothing was changed since */ proven: boolean }): number | undefined {
  return level > 1 || !s.begun || !s.calm ? undefined : s.proven ? 300 : 600;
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
