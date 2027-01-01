import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { newer, Updater } from "../src/update";

const body = Buffer.alloc(300_000, 5), sum = createHash("sha256").update(body).digest("hex");
function setup(change: { tag?: string; digest?: string; url?: string; supported?: boolean; source?: string } = {}) {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tokencode update ")), "update"), ran: string[] = [];
  let downloads = 0;
  const s: ReturnType<typeof Bun.serve> = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req): Response {
    const p = new URL(req.url).pathname;
    if (p === "/repos/me/app/releases/latest") return Response.json({ tag_name: change.tag ?? "v0.3.0", assets: [{ name: "tokencode-setup.exe", size: body.length, digest: change.digest ?? `sha256:${sum}`, browser_download_url: change.url ?? `http://127.0.0.1:${s.port}/me/app/releases/download/v0.3.0/tokencode-setup.exe` }] });
    downloads++;
    return new Response(body);
  } });
  const site = `http://127.0.0.1:${s.port}`;
  const make = (version = "0.2.0") => new Updater({ source: change.source ?? "me/app", version, supported: change.supported ?? true, api: site, site, dir, launch: (f) => ran.push(f) });
  return { make, dir, ran, downloads: () => downloads, end: () => { s.stop(true); fs.rmSync(path.dirname(dir), { recursive: true, force: true }); } };
}

test("versions compare as numbers", () => {
  expect([newer("0.10.0", "0.9.9"), newer("1.0.0", "1.0.0"), newer("0.2.0", "0.2.1")]).toEqual([true, false, false]);
});

test("a new version is downloaded once, then installed on the next start, once", async () => {
  const t = setup(), u = t.make();
  expect(await u.install(true)).toBe(false);
  await u.check(); await u.check();
  expect(u.state()).toMatchObject({ ready: "0.3.0", error: "" });
  expect(t.downloads()).toBe(1);
  expect(await t.make().install(true)).toBe(true);
  expect(fs.readFileSync(t.ran[0]!).equals(body)).toBe(true);
  expect(await t.make().install(true)).toBe(false); // it did not take: no endless loop
  expect(await t.make().install()).toBe(true); // but a click may try again
  const updated = t.make("0.3.0");
  expect(updated.state().ready).toBe(null);
  await updated.check();
  expect(fs.existsSync(t.dir)).toBe(false); // the used installer is removed
  t.end();
});

test("the page can follow a check", async () => {
  const t = setup(), u = t.make();
  expect(u.state()).toMatchObject({ busy: false, part: null });
  const work = u.check();
  expect(u.state()).toMatchObject({ busy: true, ready: null });
  await work;
  expect(u.state()).toMatchObject({ busy: false, part: null, ready: "0.3.0" });
  t.end();
});

test("a wrong checksum, a strange address or a later change is never run", async () => {
  for (const bad of [{ digest: `sha256:${"0".repeat(64)}` }, { digest: "" }, { url: "http://127.0.0.1:1/other/tokencode-setup.exe" }]) {
    const t = setup(bad), u = t.make();
    await u.check();
    expect(u.state().ready).toBe(null);
    expect(u.error).not.toBe("");
    expect(await u.install()).toBe(false);
    t.end();
  }
  const t = setup(), u = t.make();
  await u.check();
  fs.appendFileSync(path.join(t.dir, "tokencode-setup-0.3.0.exe"), "x");
  expect(await u.install()).toBe(false);
  expect(t.ran).toEqual([]);
  t.end();
});

test("nothing is fetched for old versions, other systems or builds without a source", async () => {
  for (const c of [{ tag: "v0.2.0" }, { supported: false }, { source: "" }]) {
    const t = setup(c), u = t.make();
    await u.check();
    expect([u.state().ready, t.downloads(), u.error]).toEqual([null, 0, ""]);
    t.end();
  }
});
