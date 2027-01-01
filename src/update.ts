/**
 * Updates from GitHub Releases, for the installed Windows program only. A new installer is downloaded in the
 * background, checked against the SHA-256 GitHub publishes for it, and run on the next start or on request.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pkg from "../package.json";

export const VERSION = pkg.version;
/** "owner/name" of the public repository that holds the releases. Empty: this build does not update itself. */
export const SOURCE: string = pkg.updates;
const ASSET = "tokencode-setup.exe";

export function newer(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if (x![i] !== y![i]) return (x![i] ?? 0) > (y![i] ?? 0);
  return false;
}
const hash = async (file: string) => {
  const h = createHash("sha256");
  for await (const part of fs.createReadStream(file)) h.update(part);
  return h.digest("hex");
};
/** Started from the installed copy, not from source or an unpacked file. */
export const installed = () => process.platform === "win32" && /^tokencode\.exe$/i.test(path.basename(process.execPath)) && fs.existsSync(path.join(path.dirname(process.execPath), "uninstall.exe"));

interface Ready { version: string; sha256: string; /** the automatic attempt was made */ tried?: boolean }
export interface Options { source: string; version: string; supported: boolean; api: string; site: string; dir: string; launch: (file: string) => void }

export class Updater {
  private o: Options;
  private work: Promise<void> | null = null;
  error = "";
  /** Share of the download that is here, while there is one. */
  private part: number | null = null;
  constructor(o: Partial<Options> = {}) {
    this.o = {
      source: SOURCE, version: VERSION, supported: installed(), api: "https://api.github.com", site: "https://github.com",
      dir: path.join(process.env.TOKENCODE_HOME ?? path.join(os.homedir(), ".tokencode"), "update"),
      launch: (file) => spawn(file, [], { detached: true, stdio: "ignore" }).on("error", () => {}).unref(), ...o,
    };
  }
  get active(): boolean { return this.o.supported && /^[\w.-]+\/[\w.-]+$/.test(this.o.source); }
  private note = () => path.join(this.o.dir, "ready.json");
  private file = (v: string) => path.join(this.o.dir, `tokencode-setup-${v}.exe`);
  /** A downloaded version newer than this one. */
  get ready(): Ready | null {
    try {
      const r = JSON.parse(fs.readFileSync(this.note(), "utf8")) as Ready;
      return /^\d+\.\d+\.\d+$/.test(r.version) && newer(r.version, this.o.version) && fs.existsSync(this.file(r.version)) ? r : null;
    } catch { return null; }
  }
  state() { return { version: this.o.version, on: this.active, ready: this.active ? this.ready?.version ?? null : null, busy: !!this.work, part: this.part, error: this.error }; }

  check(): Promise<void> {
    if (!this.active) return Promise.resolve();
    if (!this.work && !this.ready) try { fs.rmSync(this.o.dir, { recursive: true, force: true }); } catch { /* the installer that just ran may still be closing */ }
    return (this.work ??= this.fetchNew().then(() => { this.error = ""; }, (e) => { this.error = String(e.message); }).finally(() => { this.work = null; this.part = null; }));
  }
  private async fetchNew(): Promise<void> {
    const res = await fetch(`${this.o.api}/repos/${this.o.source}/releases/latest`, { headers: { "user-agent": "tokencode", accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(20_000) });
    if (res.status === 404) return; // nothing released yet
    if (!res.ok) throw new Error(`The update check failed (HTTP ${res.status}).`);
    const r: any = await res.json(), version = String(r.tag_name ?? "").replace(/^v/, "");
    if (!/^\d+\.\d+\.\d+$/.test(version) || !newer(version, this.o.version) || this.ready?.version === version) return;
    const asset = (Array.isArray(r.assets) ? r.assets : []).find((a: any) => a.name === ASSET), sha256 = String(asset?.digest ?? "").match(/^sha256:([0-9a-f]{64})$/)?.[1];
    if (!asset || !sha256) throw new Error("The new version has no installer with a checksum.");
    if (!String(asset.browser_download_url).startsWith(`${this.o.site}/${this.o.source}/releases/download/`)) throw new Error("The new version points to an unexpected address.");
    fs.rmSync(this.o.dir, { recursive: true, force: true }); // older downloads
    fs.mkdirSync(this.o.dir, { recursive: true });
    const part = `${this.file(version)}.part`, got = await fetch(asset.browser_download_url, { headers: { "user-agent": "tokencode" }, signal: AbortSignal.timeout(3_600_000) });
    if (!got.ok || !got.body) throw new Error(`The update could not be downloaded (HTTP ${got.status}).`);
    const out = fs.createWriteStream(part);
    let have = 0;
    for await (const chunk of got.body as any) {
      have += chunk.length;
      this.part = asset.size > 0 ? Math.min(1, have / asset.size) : 0;
      if (!out.write(chunk)) await new Promise((r) => out.once("drain", r));
    }
    await new Promise<void>((done, fail) => out.end((e?: Error | null) => (e ? fail(e) : done())));
    if ((await hash(part)) !== sha256) { fs.rmSync(part, { force: true }); throw new Error("The downloaded update was damaged and has been deleted."); }
    fs.renameSync(part, this.file(version));
    fs.writeFileSync(this.note(), JSON.stringify({ version, sha256 }));
  }
  /** Start the installer. The caller must then exit: the installer waits for it, and opens the new version. */
  async install(auto = false): Promise<boolean> {
    const r = this.active ? this.ready : null;
    if (!r || (auto && r.tried)) return false; // after a failed attempt, only on request
    if ((await hash(this.file(r.version))) !== r.sha256) { fs.rmSync(this.o.dir, { recursive: true, force: true }); return false; }
    fs.writeFileSync(this.note(), JSON.stringify({ ...r, tried: true }));
    this.o.launch(this.file(r.version));
    return true;
  }
}
