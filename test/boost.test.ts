import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { choice, choose, pick, type Proc } from "../src/boost";

let n = 100;
const p = (name: string, where: string, title = "", mb = 100): Proc => ({ id: ++n, name, bytes: mb * 1e6, path: where, title });
const W = "C:\\Windows", P = "C:\\Program Files";
const names = (l: Proc[]) => pick(l, W).apps.map((a) => a.name);

test("only launchers, helpers and programs with a window are offered", () => {
  const r = pick([
    p("steam", `${P}\\Steam\\steam.exe`), p("steamwebhelper", `${P}\\Steam\\steamwebhelper.exe`),
    p("Code", `${P}\\Code\\Code.exe`, "main.ts"), p("Code", `${P}\\Code\\Code.exe`, "", 400),
    p("nvcontainer", `${P}\\NVIDIA\\nvcontainer.exe`), p("MsMpEng", ""), p("explorer", `${W}\\explorer.exe`, "Files"),
    p("SystemSettings", `${W}\\ImmersiveControlPanel\\SystemSettings.exe`, "Settings"), p("steam", `${W}\\steam.exe`),
  ], W);
  expect(r.apps.map((a) => [a.name, a.safe, a.ids.length])).toEqual([["Steam", true, 2], ["code", false, 2]]);
  expect(r.apps[1]!.bytes).toBe(500e6);
});
test("the browser, tokencode, model servers and terminals are never offered", () => {
  const r = pick([p("chrome", `${P}\\c.exe`, "tokencode control", 900), ...["tokencode", "llama-server", "WindowsTerminal", "node"].map((x) => p(x, `${P}\\x.exe`, "window"))], W);
  expect(r.apps).toEqual([]);
  expect(r.browser).toBe(900e6);
  const own = pick([p("chrome", `${P}\\c.exe`, "News", 900), p("msedgewebview2", `${P}\\w.exe`, "x")], W, true); // tokencode has its own window
  expect(own.apps.map((a) => [a.label, a.safe])).toEqual([["Chrome, with all its tabs", false]]);
});
test("launchers stay while a game runs", () => {
  const steam = p("steam", `${P}\\Steam\\steam.exe`), wall = p("wallpaper64", `${P}\\Steam\\steamapps\\common\\wallpaper_engine\\wallpaper64.exe`);
  expect(names([steam, wall])).toEqual(["Steam", "Wallpaper Engine"]);
  expect(names([steam, wall, p("game", `${P}\\Steam\\steamapps\\common\\Game\\game.exe`)])).toEqual(["Wallpaper Engine"]);
});
test("nothing is closed on its own until chosen", () => {
  const before = process.env.TOKENCODE_HOME, home = (process.env.TOKENCODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode boost ")));
  try {
    expect(choice()).toEqual({ auto: false, names: [] });
    choose({ auto: true, names: ["Steam"] });
    expect(choice()).toEqual({ auto: true, names: ["Steam"] });
  } finally { if (before === undefined) delete process.env.TOKENCODE_HOME; else process.env.TOKENCODE_HOME = before; fs.rmSync(home, { recursive: true }); }
});
