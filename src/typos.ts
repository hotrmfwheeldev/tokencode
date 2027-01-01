/**
 * Small models take a misspelled name ("fabrioc") for a tool they do not know. Names that people type often are compared
 * here, and the model is told what was probably meant. The message itself is never changed.
 */
const NAMES = `Minecraft Fabric Forge NeoForge Spigot Bukkit Roblox Unity Unreal Godot Blender Pygame Phaser
Python JavaScript TypeScript Kotlin Swift Haskell Elixir Flutter Electron Tauri Android Windows Linux Ubuntu Arduino Raspberry
React Angular Svelte Next.js Node Express Vite Webpack Tailwind Bootstrap jQuery Three.js Canvas WebGL Redux Remix
Flask Django FastAPI Laravel Rails Spring Gradle Maven Docker Dockerfile Kubernetes Terraform Ansible Nginx Apache
Postgres PostgreSQL MySQL SQLite MongoDB Redis Firebase Supabase Prisma GraphQL Discord Telegram Twitch Spotify YouTube
Pandas NumPy PyTorch TensorFlow Jupyter Selenium Playwright Puppeteer Jest Vitest Pytest Markdown GitHub GitLab
Fortnite Tetris Pong Chess Sudoku Wordle Ollama Qwen HTML JSON YAML
Nest.js Nuxt Nuxt.js Deno Preact Rust Java Ruby Scala Solid Astro Expo Mocha Keras Polars Gradio MariaDB Quilt Paper Llama Gemma Dory Basalt`.split(/\s+/);
/** Real words that are one slip away from a name above. */
const WORDS = new Set(`annular apace astor basal bender blander bleeder blended blinder blonder blunder chefs chest chests chews cress decker
demo dena deng dens dent deny deon dicker dino discard discoed docked docket dopy dora dork dorky dorm dowry ejection
election elections electors electric electrode electronic empress erection fireball flack flak flank flash flatter
fluster fluttery footnote forage force fore forged forger forget forgo forte fortunate freebase gamma grable grade
jana jason jess jets jupiter just lama linus mavin next nods nome none nope nose note nude pager paler pamper panda
pang papery pastures pauper payer phase phased phases ping piper polar polaris pond pone pony poplars postured
postures preach prism prisms prong quiet quill quit raids rail rains reach redid reds reis remit rest roils rube rubs
rudy rugby runt ruse rush rusk russ rusty ruts scalar scald scale scalp scaly shift sift siring slid sold soled soli
solis sparing sporing sprang sprig springy sprint sprung spying stolid string svelter telegraph unify unit unite units
unread unseal unti vibe vice vile vilest vine vise vito vote widows window winnows yams yawl`.split(/\s+/));
const known = new Map(NAMES.map((n) => [n.toLowerCase(), n]));

/** Letters missing, added, swapped or wrong, counted up to `max`. */
export function slips(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let older: number[] = [], last = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(last[j]! + 1, row[j - 1]! + 1, last[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j]!, older[j - 2]! + 1);
    }
    older = last;
    last = row;
  }
  return last[b.length]!;
}

/** What misspelled names in a message probably mean. Code, paths, addresses and words from the `project` are left alone. */
export function typos(text: string, project = ""): { typed: string; meant: string }[] {
  const plain = text.slice(0, 4000).replace(/```[\s\S]*?(```|$)|`[^`]*`|"[^"\n]*"|\S*[\\/_@:=(){}<>]\S*/g, " ");
  const out = new Map<string, string>(), own = project.toLowerCase();
  for (const [typed] of plain.matchAll(/(?<![\w.-])[a-z]+(\.js)?(?![\w-]|\.\w)/gi)) {
    const w = typed.toLowerCase();
    if (w.length < 4 || known.has(w) || known.has(w.replace(/s$/, "")) || WORDS.has(w) || own.includes(w)) continue;
    let best: { name: string; n: number } | null = null, tie = false;
    for (const [low, name] of known) {
      const max = Math.min(w.length, low.length) >= 8 ? 2 : 1;
      if (low[0] !== w[0] && !(low[0] === w[1] && low[1] === w[0])) continue; // the first letter is rarely wrong
      const n = slips(w, low, max);
      if (n > max || (best && n > best.n)) continue;
      tie = !!best && n === best.n;
      best = { name, n };
    }
    if (best && !tie) out.set(typed, best.name);
  }
  return [...out].slice(0, 5).map(([typed, meant]) => ({ typed, meant }));
}
export const typoNote = (t: { typed: string; meant: string }[]) =>
  `Typos in the message above: ${t.map((x) => `"${x.typed}" probably means ${x.meant}`).join(", ")}. Work with the correct names and do not look for the misspelled ones.`;
