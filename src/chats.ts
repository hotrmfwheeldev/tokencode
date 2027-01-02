/** Projects and their saved chats, kept in ~/.tokencode so they survive restarts and stay out of repositories. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface Chat { id: string; root: string; title: string; updated: number; context: unknown; events: string[] }

const base = () => path.join(process.env.TOKENCODE_HOME ?? path.join(os.homedir(), ".tokencode"));
const chatDir = () => path.join(base(), "chats");
const chatFile = (id: string) => {
  if (!/^[a-z0-9-]+$/.test(id)) throw new Error("bad chat id");
  return path.join(chatDir(), `${id}.json`);
};
const read = <T>(file: string, fallback: T): T => {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
};
const write = (file: string, data: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file); // a crash never leaves half a chat
};

/** Most recently used first; folders that no longer exist are hidden. */
export function projects(): string[] {
  return read<string[]>(path.join(base(), "projects.json"), []).filter((p) => fs.existsSync(p));
}
/** `behind` the one that is open, if it does not open now. */
export function addProject(root: string, behind = false): string {
  const full = fs.realpathSync(path.resolve(root));
  if (!fs.statSync(full).isDirectory()) throw new Error("not a folder");
  const others = projects().filter((p) => p !== full);
  write(path.join(base(), "projects.json"), behind ? [...others.slice(0, 1), full, ...others.slice(1)] : [full, ...others]);
  return full;
}
export const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
export const saveChat = (chat: Chat) => write(chatFile(chat.id), chat);
export const loadChat = (id: string): Chat | null => read<Chat | null>(chatFile(id), null);
export const deleteChat = (id: string) => fs.rmSync(chatFile(id), { force: true });
export function listChats(): Pick<Chat, "id" | "root" | "title" | "updated">[] {
  let names: string[] = [];
  try { names = fs.readdirSync(chatDir()).filter((n) => n.endsWith(".json")); } catch { return []; }
  return names
    .flatMap((n) => {
      const c = read<Chat | null>(path.join(chatDir(), n), null);
      return c ? [{ id: c.id, root: c.root, title: c.title, updated: c.updated }] : [];
    })
    .sort((a, b) => b.updated - a.updated);
}
