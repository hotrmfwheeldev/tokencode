/** Small models reach for the file tools even when they are asked for a poem. These messages need none. */

/** Anything here may be about the project, so the model keeps its tools. */
const PROJECT = /```|[\\/]\w|\b[\w-]+\.[a-z]\w{0,4}\b|\b(files?|folders?|director(y|ies)|repo(sitory)?|projects?|code\w*|bugs?|tests?|function\w*|class(es)?|scripts?|program\w*|apps?|websites?|web ?pages?|sites?|components?|api|readme|pictures?|images?|photos?|3-?d models?|changelog|docs?|documentation|comments?|commits?|pull requests?|release notes|install\w*|run|build|fix|debug|refactor|implement|edit|delete|rename|save|create a|open|search|screen|click|browser|html|css|json|sql|regex|python|java\w*|typescript|react|node|bash|powershell|database|server|terminal|command|error|variables?|algorithm|this|these|above|attached)\b/i;
const KIND = "story|stories|poem|haiku|limerick|song|lyrics|rap|essay|paragraph|email|e-mail|letter|speech|toast|joke|riddle|tweet|caption|slogan|tagline|script for a video|blog ?post|article|product description|review|bio|cover letter|summary of|text message|diary entry|dialogue|monologue|scene|fairy ?tale|sentence|ideas for|names for|list of";
const ASKS = new RegExp(`\\b(write|make|draft|compose|tell|give|create|come up with|generate|i need|i want|can you do)\\b.{0,60}\\b(${KIND})s?\\b`, "i");
const CHAT = /^\s*(hi+|hey+|hello|yo|sup|good (morning|evening|afternoon|night)|thanks?( you)?|thx|ty|how are you|who are you|what can you do|what'?s up|lol|cool|nice|great|wow)((,? (there|man|bro|dude|so much|a lot|again|today|doing|for (that|everything|the help)|hi|hey|thanks?( you)?|how are you|what'?s up|cool|nice|great|lol))*[\s!.?,:)]*)$/i;

/** "hey", "thanks": nothing to look up. */
export const smallTalk = (text: string): boolean => CHAT.test(text);
/** Is this plain writing or small talk? When in doubt it is not. */
export function justTalk(text: string): boolean {
  if (text.length > 2000) return false;
  return !PROJECT.test(text) && (ASKS.test(text) || CHAT.test(text));
}
export const TALK = "The message above is not about the project. Write the full answer directly in your reply now. Use no tools, read no files and save no file.";
