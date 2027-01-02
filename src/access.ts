/** Which calls must wait for which. A call depends only on EARLIER conflicting calls, so no deadlocks. */
import path from "node:path";

export type Access =
  | { kind: "read" | "search" | "write"; paths: string[] }
  | { kind: "exclusive" | "parallel-shell" | "jobs" | "none" };

const overlaps = (a: string[], b: string[]) =>
  a.some((x) => b.some((y) => x === y || x.startsWith(y + path.sep) || y.startsWith(x + path.sep)));

export function accessOf(name: string, args: any, root: string): Access {
  const abs = (list: unknown[]) => list.filter((p): p is string => typeof p === "string").map((p) => path.resolve(root, p));
  const files = [args?.path, ...(Array.isArray(args?.paths) ? args.paths : [])];
  if (name === "edit_file") return { kind: "write", paths: abs(files) };
  if (name === "read_file" || name === "outline" || name === "view_image") return { kind: "read", paths: abs(files) };
  if (name === "search_code" || name === "list_files") return { kind: "search", paths: abs([args?.path ?? "."]) };
  if (name === "run_shell") return { kind: args?.independent === true ? "parallel-shell" : "exclusive" };
  // One mouse, one keyboard, one graphics card: nothing else may run meanwhile.
  if (name === "screen_look" || name === "screen_do" || name === "rough_cut" || name === "make_media") return { kind: "exclusive" };
  if (name === "check_job") return { kind: "jobs" };
  return { kind: "none" };
}

export function conflicts(a: Access, b: Access): boolean {
  if (a.kind === "none" || b.kind === "none") return false;
  if (a.kind === "exclusive" || b.kind === "exclusive") return true;
  if (a.kind === "write" || b.kind === "write") {
    if (a.kind === "parallel-shell" || b.kind === "parallel-shell") return true;
    return "paths" in a && "paths" in b && overlaps(a.paths, b.paths);
  }
  return (a.kind === "jobs" && b.kind === "parallel-shell") || (b.kind === "jobs" && a.kind === "parallel-shell");
}
