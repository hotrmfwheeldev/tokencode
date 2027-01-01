/**
 * tokencode — repository scanner.
 *
 * Builds a compact, stable repository map: languages, project type, package
 * managers, entry points, key files and a bounded directory tree. Designed
 * to be cheap enough to refresh after file changes, without ever sending the
 * whole repository to the model.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import type { Logger } from "./types";
import { fnv1a } from "./util";

const IGNORE_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "out", "target", "vendor", "__pycache__",
  ".venv", "venv", ".next", ".nuxt", "coverage", ".tokencode", ".cache", "deps", "_build",
  ".idea", ".gradle", ".pytest_cache", ".mypy_cache", ".tox", "site-packages", ".pnpm-store",
  "Pods", ".turbo", ".output", "tmp", "temp", ".sandbox",
]);

const SKIP_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".pdf", ".zip", ".gz", ".tgz",
  ".tar", ".br", ".7z", ".rar", ".mp4", ".mp3", ".wav", ".ogg", ".mov", ".woff", ".woff2",
  ".ttf", ".otf", ".eot", ".sqlite", ".db", ".wasm", ".exe", ".dll", ".so", ".dylib",
  ".bin", ".lockb", ".node", ".pyc", ".class", ".jar", ".o", ".a", ".min.js",
]);

const LANG_BY_EXT: Record<string, string> = {
  ".ts": "TypeScript", ".tsx": "TypeScript", ".mts": "TypeScript",
  ".js": "JavaScript", ".jsx": "JavaScript", ".mjs": "JavaScript", ".cjs": "JavaScript",
  ".py": "Python", ".rs": "Rust", ".go": "Go", ".java": "Java", ".kt": "Kotlin",
  ".c": "C", ".h": "C", ".cpp": "C++", ".cc": "C++", ".hpp": "C++", ".cs": "C#",
  ".rb": "Ruby", ".php": "PHP", ".swift": "Swift", ".scala": "Scala", ".lua": "Lua",
  ".sh": "Shell", ".bash": "Shell", ".md": "Markdown", ".json": "JSON",
  ".yaml": "YAML", ".yml": "YAML", ".toml": "TOML", ".css": "CSS", ".html": "HTML",
};

const MANAGER_FILES: Record<string, string> = {
  "bun.lock": "bun", "bun.lockb": "bun", "package-lock.json": "npm",
  "pnpm-lock.yaml": "pnpm", "yarn.lock": "yarn", "Cargo.toml": "cargo",
  "go.mod": "go", "uv.lock": "uv", "pyproject.toml": "pip", "requirements.txt": "pip",
  "Pipfile": "pipenv", "pom.xml": "maven", "build.gradle": "gradle",
  "CMakeLists.txt": "cmake", "Makefile": "make", "composer.json": "composer",
  "Gemfile": "bundler", "mix.exs": "mix", "deno.json": "deno",
};

const ENTRY_CANDIDATES = [
  "src/index.ts", "src/main.ts", "index.ts", "main.ts", "src/index.js", "src/main.js",
  "index.js", "main.js", "src/main.py", "main.py", "app.py", "src/lib.rs", "src/main.rs",
  "main.go", "cmd/main.go", "app/main.go", "src/App.tsx", "app.tsx", "server.ts", "server.js",
];

const KEY_FILES = [
  "package.json", "tsconfig.json", "jsconfig.json", "bunfig.toml", "Cargo.toml",
  "go.mod", "pyproject.toml", "setup.py", "requirements.txt", "build.gradle",
  "pom.xml", "CMakeLists.txt", "Makefile", "Dockerfile", "docker-compose.yml",
  "README.md", "README", ".env.example", ".editorconfig", "biome.json", "eslint.config.js",
  ".eslintrc", "prettier.config.js", "vite.config.ts", "webpack.config.js",
];

export interface RepoFile {
  path: string;
  size: number;
}

export interface RepoScan {
  root: string;
  files: RepoFile[];
  totalFiles: number;
  truncated: boolean;
  totalBytes: number;
  languages: Array<{ lang: string; count: number }>;
  managers: string[];
  entries: string[];
  keyFiles: string[];
  projectName: string | null;
  scripts: string[];
  mapText: string;
  hash: string;
  scannedAt: number;
  scanMs: number;
}

export class RepoScanner {
  private dirty = true;
  private last: RepoScan | null = null;
  private changedPaths = new Set<string>();

  constructor(private root: string, private log: Logger, private maxFiles = 4000) {}

  setRoot(root: string): void {
    this.root = root;
    this.dirty = true;
  }

  /** Tools call this when repository content may have changed. */
  markDirty(paths: string[] = []): void {
    this.dirty = true;
    for (const p of paths) this.changedPaths.add(p);
  }

  /** Rescan if dirty; returns the fresh scan or null when unchanged. */
  async refreshIfDirty(): Promise<RepoScan | null> {
    if (!this.dirty) return null;
    this.dirty = false;
    this.changedPaths.clear();
    const scan = await this.scan();
    const changed = !this.last || scan.hash !== this.last.hash;
    this.last = scan;
    if (changed) {
      this.log.event("repo.rescan", { files: scan.totalFiles, hash: scan.hash, ms: scan.scanMs });
      return scan;
    }
    return null;
  }

  get current(): RepoScan | null {
    return this.last;
  }

  /** Register an externally produced scan as the current cache (boot path). */
  setInitial(scan: RepoScan): void {
    this.last = scan;
    this.dirty = false;
    this.changedPaths.clear();
  }

  async scan(): Promise<RepoScan> {
    const t0 = performance.now();
    const files: RepoFile[] = [];
    let truncated = false;

    const walk = async (dir: string, depth: number): Promise<void> => {
      if (files.length >= this.maxFiles || depth > 12) {
        if (files.length >= this.maxFiles) truncated = true;
        return;
      }
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        if (files.length >= this.maxFiles) {
          truncated = true;
          return;
        }
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (IGNORE_DIRS.has(ent.name) || (ent.name.startsWith(".") && ent.name !== ".github")) continue;
          await walk(full, depth + 1);
        } else if (ent.isFile()) {
          const ext = path.extname(ent.name).toLowerCase();
          if (SKIP_EXT.has(ext) || ent.name.endsWith(".min.js")) continue;
          let size = 0;
          try {
            size = (await fsp.stat(full)).size;
          } catch {
            continue;
          }
          if (size > 1024 * 1024) continue; // skip big files entirely
          files.push({ path: path.relative(this.root, full), size });
        }
      }
    };

    await walk(this.root, 0);
    files.sort((a, b) => a.path.localeCompare(b.path));

    const languages = new Map<string, number>();
    let totalBytes = 0;
    const pathSet = new Set(files.map((f) => f.path));
    for (const f of files) {
      totalBytes += f.size;
      const lang = LANG_BY_EXT[path.extname(f.path).toLowerCase()];
      if (lang) languages.set(lang, (languages.get(lang) ?? 0) + 1);
    }
    const langList = [...languages.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([lang, count]) => ({ lang, count }));

    const managers: string[] = [];
    for (const [file, manager] of Object.entries(MANAGER_FILES)) {
      if (pathSet.has(file) && !managers.includes(manager)) managers.push(manager);
    }
    const entries = ENTRY_CANDIDATES.filter((e) => pathSet.has(e)).slice(0, 4);
    const keyFiles = KEY_FILES.filter((k) => pathSet.has(k)).slice(0, 12);

    // package.json intel (cheap, bounded)
    let projectName: string | null = null;
    let scripts: string[] = [];
    if (pathSet.has("package.json")) {
      try {
        const pkg = JSON.parse(await fsp.readFile(path.join(this.root, "package.json"), "utf8"));
        projectName = typeof pkg?.name === "string" ? pkg.name : null;
        if (pkg?.scripts && typeof pkg.scripts === "object") scripts = Object.keys(pkg.scripts).slice(0, 8);
      } catch {
        /* unreadable package.json — ignore */
      }
    }

    const mapText = this.buildMap(files, totalBytes, truncated);
    const hash = fnv1a(JSON.stringify(files.map((f) => `${f.path}:${f.size}`)) + totalBytes);
    return {
      root: this.root,
      files,
      totalFiles: files.length,
      truncated,
      totalBytes,
      languages: langList,
      managers,
      entries,
      keyFiles,
      projectName,
      scripts,
      mapText,
      hash,
      scannedAt: Date.now(),
      scanMs: performance.now() - t0,
    };
  }

  /** Compact, deterministic tree for the environment message. */
  private buildMap(files: RepoFile[], totalBytes: number, truncated: boolean): string {
    const cap = 3200;
    const lines: string[] = [];
    lines.push(`${files.length} tracked files · ${(totalBytes / 1024).toFixed(0)} KB${truncated ? " (listing truncated)" : ""}`);

    // Group by top-level directory (2 levels max), keep it stable.
    const dirs = new Map<string, RepoFile[]>();
    const topLevel: RepoFile[] = [];
    for (const f of files) {
      const sep = f.path.indexOf("/");
      if (sep === -1) topLevel.push(f);
      else {
        const d = f.path.slice(0, sep);
        const list = dirs.get(d) ?? [];
        list.push(f);
        dirs.set(d, list);
      }
    }

    const fmtSize = (n: number) => (n < 1024 ? `${n}B` : `${(n / 1024).toFixed(0)}k`);
    const renderFile = (f: RepoFile) => `  ${f.path.replace(/^([^/]+\/)/, "$1")}${f.path.includes("/") ? "" : ""} (${fmtSize(f.size)})`;

    for (const f of topLevel.slice(0, 14)) {
      lines.push(f.path + ` (${fmtSize(f.size)})`);
    }
    if (topLevel.length > 14) lines.push(`  … +${topLevel.length - 14} top-level files`);

    const dirNames = [...dirs.keys()].sort();
    for (const d of dirNames) {
      const list = dirs.get(d)!;
      const bytes = list.reduce((a, b) => a + b.size, 0);
      lines.push(`${d}/  (${list.length} files, ${(bytes / 1024).toFixed(0)} KB)`);
      const show = list.slice(0, 8);
      for (const f of show) {
        const rel = f.path.slice(d.length + 1);
        lines.push(`  ${rel} (${fmtSize(f.size)})`);
      }
      if (list.length > 8) lines.push(`  … +${list.length - 8} more`);
      // stop when the map grows too large
      const projected = lines.join("\n").length;
      if (projected > cap) {
        lines.push(`… (repo map clipped at ~${cap} chars — use search_code/read_file for details)`);
        break;
      }
    }
    let text = lines.join("\n");
    if (text.length > cap) text = text.slice(0, cap) + "\n… (repo map clipped)";
    return text;
  }
}
