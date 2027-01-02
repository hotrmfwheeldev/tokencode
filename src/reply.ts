/**
 * What of a model's text is the reply. Small models think aloud between their tool calls, also with thinking turned off, and
 * then end it with a </think> that nobody opened. The user sees that only in the folded thinking block. The reply comes when the work is done.
 */
const END = "</think>";
export function parts(text: string): { aside: string; reply: string } {
  const at = text.lastIndexOf(END);
  return at < 0 ? { aside: "", reply: text } : { aside: text.slice(0, at).replaceAll(END, "").trim(), reply: text.slice(at + END.length).trim() };
}

const WORK = /\b(make|build|creat|add|fix|writ|chang|implement|improv|remov|delet|updat|refactor|renam|mov|install|run|set up|turn|open|play|continue|finish|try)\w*\b/i;
/** A question, whose answer may be long and is worth reading while it comes. */
export const asks = (text: string): boolean => (/\?\s*$/.test(text) || /^\s*(how|what|why|where|which|who|when|explain|describe|tell me|is|are|does|do|summari[sz]e)\b/i.test(text)) && !WORK.test(text);

const TURNS = /\b(actually|wait|hmm|let me|let's see|maybe|perhaps|i'll just|i bet|no —|no,)/gi;
/** "Actually, maybe it is line 5. Wait, let me look again": a model that talks to itself instead of looking. */
export function circling(text: string): boolean {
  const t = text.slice(-2000), n = t.length < 1200 ? 0 : (t.match(TURNS)?.length ?? 0);
  return n >= 12;
}
export const ACT = "You were going in circles, so that was cut off. Do not think aloud. Make the next tool call now: read the exact lines with read_file, search with search_code, run it to see the real error, or make the change.";
export const SAY = "Nothing of that reached the user, as all of it was thinking. If something is still to do, do it now with tool calls. Otherwise write the short reply now.";
/** The reply shows a call of a tool as text, so nothing of it was done. */
export const SHOWN = "Nothing was run or changed: your reply only shows the call as text. Call the tool itself now.";
