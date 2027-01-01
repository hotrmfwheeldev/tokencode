import { expect, test } from "bun:test";
import { ContextManager } from "../src/context";
import { DEFAULT_CONFIG } from "../src/config";
import { createLogger } from "../src/log";
import { overviewChanges } from "../src/prompt";

const overview = (top: string[], src: string[], more = 0, facts = "today: 2027-01-01\nmodel: qwen") =>
  `<env>\n${facts}\nlanguages: JavaScript(${top.length})\n</env>\n\n<repo_map>\n${top.length + src.length} tracked files · ${top.length} KB\n${top.map((f) => `${f} (${f.length}k)`).join("\n")}\nsrc/  (${src.length + more} files, 9 KB)\n${src.map((f) => `  ${f} (20B)`).join("\n")}${more ? `\n  … +${more} more` : ""}\n</repo_map>\n\nIt may be stale.`;

test("only what matters about a changed project is told", () => {
  const a = overview(["game.html"], ["a.js", "b.js"]);
  expect(overviewChanges(a, a)).toBeNull();
  expect(overviewChanges(a, a.replace("(9k)", "(40k)").replace("(20B)", "(3k)"))).toBeNull(); // sizes
  expect(overviewChanges(a, overview(["game.html", "car.js"], ["b.js", "lib/c.js"]))).toBe("new files: car.js, src/lib/c.js\nno longer there: src/a.js");
  expect(overviewChanges(a, overview(["game.html"], ["a.js", "b.js"], 0, "today: 2027-01-02\nmodel: qwen"))).toBe("today: 2027-01-02");
  // b.js only moved out of a list that is cut short
  expect(overviewChanges(overview(["game.html"], ["a.js", "b.js"], 3), overview(["game.html"], ["a.js", "aa.js"], 4))).toBeNull();
});

test("a shortened chat gets the fresh overview, as it is read again anyway", () => {
  const ctx = new ContextManager({ ...DEFAULT_CONFIG, maxContextTokens: 3000 }, createLogger(null, "t"));
  ctx.setEnv({ role: "system", content: overview(["game.html"], ["a.js"]) });
  ctx.addUser("make it");
  ctx.describe({ role: "system", content: overview(["game.html", "car.js"], ["a.js"]) });
  expect(ctx.messages()[0]!.content).not.toContain("car.js");
  expect(ctx.messages().at(-1)!.content).toContain("new files: car.js");
  for (let i = 0; i < 9; i++) { ctx.addUser(`and ${i}`); ctx.bumpStep(); ctx.addAssistant({ role: "assistant", content: "Words in a row. ".repeat(100) }); }
  expect(ctx.maybeCompact()).not.toBeNull();
  expect(ctx.messages()[0]!.content).toContain("car.js");
  expect(ctx.messages().filter((m) => m.content.includes("The project changed"))).toEqual([]);
});
