import { expect, test } from "bun:test";
import { slips, typos } from "../src/typos";
const read = (s: string, project?: string) => typos(s, project).map((t) => t.meant);

test("misspelled names are recognised", () => {
  expect(read("make me a fabrioc mod that adds a ruby item")).toEqual(["Fabric"]);
  expect(read("set up a recat app with tialwind")).toEqual(["React", "Tailwind"]);
  expect(read("write a dcokerfile for a noed app")).toEqual(["Dockerfile", "Node"]);
  expect(read("a pyhton flaks server, and a minecarft mod")).toEqual(["Python", "Flask", "Minecraft"]);
  expect(slips("recat", "react", 1)).toBe(1);
});
test("real words, other tools, code and the project's own names are left alone", () => {
  for (const s of ["make me a html game that is jsut html", "unite the strings and note what the phases forgot", "use nest.js and nuxt, not next.js", "what is fabric", "fix `recat` in src/recat.ts", "deno, java and rust", "print the Nodes"]) expect(read(s)).toEqual([]);
  expect(read("why does fabrik fail", "src/fabrik.ts")).toEqual([]);
});
