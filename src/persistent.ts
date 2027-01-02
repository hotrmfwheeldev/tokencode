/** Persistent mode: round after round of improving a project, until the user presses Stop. */
import type { TurnResult } from "./types";
import type { Version } from "./versions";

/** What a round looks at. They take turns, or a small model polishes the same corner for hours. */
export const AREAS = [
  { name: "a missing feature", text: "add the one feature that users would miss most. If you have search_web, first look up what the best ones of this kind offer" },
  { name: "bugs", text: "look for bugs. Read one part of the code closely, think of unusual input and of what happens in the wrong order, and fix what is wrong" },
  { name: "look and feel", text: "make it look and feel better: layout, colours, movement, clear words, quick reactions" },
  { name: "the first minute", text: "use it in your mind like someone who sees it for the first time, and remove the biggest obstacle" },
  { name: "speed and order", text: "make the slowest or most tangled part quicker and simpler, without changing what it does" },
  { name: "tests", text: "test what is most likely to break, and fix what the tests find. Without a test setup, write a small script, run it and delete it" },
];

export interface Round { n: number; area: string; text: string }
export interface Work {
  goal: string;
  signal: AbortSignal;
  /** agents that work at the same time */
  team?(): number;
  /** one task of the agent */
  turn(text: string, first: boolean): Promise<TurnResult>;
  /** the user's check, if one is set */
  check(): Promise<{ ok: boolean; output: string } | null>;
  /** null: no file changed */
  save(text: string, ok: boolean): Promise<Version | null>;
  back(v: Version): Promise<void>;
  /** what the user wrote meanwhile */
  wishes(): string[];
  /** starts the engine again if it ended */
  revive(): Promise<void>;
  onRound(r: Round): void;
  onSaved(r: Round, v: Version): void;
  note(text: string): void;
  sleep?(ms: number): Promise<void>;
}

/** What was done, in one line, from the model's last words. */
export function gist(text: string): string {
  const plain = text.replace(/```[\s\S]*?(```|$)/g, " ").replace(/[*_`#>|]/g, "").split("\n").map((l) => l.replace(/^\s*(?:[-•]|\d+[.)])\s+/, "").trim()).filter(Boolean);
  const line = plain.find((l) => l.length > 15 && !l.endsWith(":")) ?? plain[0] ?? "";
  const s = line.match(/^.{15,}?[.!?](?=\s|$)/)?.[0] ?? line;
  return s.length > 180 ? `${s.slice(0, 177).trimEnd()}…` : s;
}

const RULES = "You work in persistent mode: round after round, without a break, until the user stops you. Nobody answers questions, so decide yourself. Do not write plans or reports into files.";

export function roundText(o: { n: number; goal: string; done: string[]; area: string; wishes?: string[]; broken?: string; unfinished?: boolean; idle?: boolean; team?: number }): string {
  if (o.n === 1) return `${o.goal}\n\n(${RULES} This is round 1: make a complete version that works, and test it. Later rounds improve it.)`;
  const done = o.done.slice(-20), from = o.done.length - done.length;
  const job = o.wishes?.length ? `The user wrote meanwhile, and this comes first:\n${o.wishes.map((w) => `"""${w}"""`).join("\n")}`
    : o.broken ? `The check fails after the last round. Find the cause and fix it, nothing else:\n${o.broken}`
    : o.unfinished ? "The last round ended before its work was finished. Look at what is there and finish it."
    : `In this round, ${o.area}.`;
  return [
    `Round ${o.n}. ${RULES}`,
    `The goal, in the user's words:\n"""${o.goal}"""`,
    done.length ? `Done so far:\n${done.map((d, i) => `${from + i + 1}. ${d}`).join("\n")}` : "",
    job,
    `${o.idle ? "The last round changed nothing, so choose something else this time. " : ""}Read the files you need, choose ${(o.team ?? 1) > 1 ? `up to ${o.team} improvements that a user would notice, each in other files, so that agents can do them at the same time. Finish` : "ONE improvement that a user would notice, finish"} ${(o.team ?? 1) > 1 ? "them" : "it"} completely and test ${(o.team ?? 1) > 1 ? "them" : "it"}. Keep what works, and do not repeat what is done. End with one sentence that says what is better now.`,
  ].filter(Boolean).join("\n\n");
}

/** Ends only when the user stops it, or when the engine cannot be reached any more. Returns the number of finished rounds. */
export async function persist(w: Work): Promise<number> {
  const sleep = w.sleep ?? ((ms: number) => new Promise<void>((done) => { const t = setTimeout(done, ms); w.signal.addEventListener("abort", () => { clearTimeout(t); done(); }, { once: true }); }));
  const done: string[] = [];
  let good = await w.save("Before persistent mode", true).catch(() => null), broken = "", bad = 0, faults = 0, area = 0, unfinished = false, idle = false, kept: string[] = [];
  for (let n = 1; ; n++) {
    if (w.signal.aborted) return n - 1;
    const wishes: string[] = [...kept, ...w.wishes()], now = AREAS[area % AREAS.length]!;
    const plain = n > 1 && !wishes.length && !broken && !unfinished;
    const r: Round = { n, area: n === 1 ? "the first version" : wishes.length ? "what you wrote" : broken ? "repairing" : unfinished ? "finishing the last round" : now.name, text: "" };
    w.onRound(r);
    const t = await w.turn(roundText({ n, goal: w.goal, done, area: now.text, wishes, broken, unfinished, idle, team: w.team?.() }), n === 1);
    if (t.cancelled || w.signal.aborted) return n - 1;
    kept = t.error ? wishes : []; // not done yet
    if (t.error) {
      if (++faults > 6) { w.note("Persistent mode ended: the model did not answer several times in a row."); return n - 1; }
      await sleep(Math.min(5 * 60_000, 5000 * 2 ** faults));
      if (w.signal.aborted) return n - 1;
      await w.revive().catch(() => {});
      unfinished = n > 1 || t.toolOps > 0;
      if (!unfinished) n = 0; // nothing was begun, so the first round starts again
      continue;
    }
    faults = 0;
    if (plain) area++;
    unfinished = t.truncated;
    r.text = gist(t.finalText) || "Worked on the project";
    const check = await w.check();
    if (w.signal.aborted) return n;
    broken = check && !check.ok ? check.output : "";
    const v = await w.save(`Round ${n}: ${r.text}`, !broken).catch((e) => { w.note(`This round could not be saved: ${e.message}`); return null; });
    idle = !v;
    if (v) { w.onSaved(r, v); if (!broken) done.push(r.text); }
    bad = broken ? bad + 1 : 0;
    if (!broken && v) good = v;
    if (bad >= 3 && good) { // three tries to repair it are enough
      await w.back(good);
      w.note("The check still failed after three rounds, so the project is back at the last version that passed.");
      done.push(`(Tried and taken back, as the check failed: ${r.text})`);
      broken = ""; bad = 0;
    }
  }
}
