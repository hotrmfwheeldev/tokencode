/** Small line diff for review in the GUI. Never sent to the model. */
export function lineDiff(before: string, after: string, context = 3): string {
  const a = before === "" ? [] : before.split("\n"), b = after.split("\n");
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let t = 0;
  while (t < a.length - s && t < b.length - s && a[a.length - 1 - t] === b[b.length - 1 - t]) t++;
  const x = a.slice(s, a.length - t), y = b.slice(s, b.length - t);
  const mid: string[] = [];
  if (x.length * y.length <= 4_000_000) {
    const L = Array.from({ length: x.length + 1 }, () => new Uint32Array(y.length + 1));
    for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    let i = 0, j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) { mid.push(" " + x[i]); i++; j++; }
      else if (i < x.length && (j >= y.length || L[i + 1][j] >= L[i][j + 1])) mid.push("-" + x[i++]);
      else mid.push("+" + y[j++]);
    }
  } else mid.push(...x.map((l) => "-" + l), ...y.map((l) => "+" + l));
  const all = [...a.slice(0, s).map((l) => " " + l), ...mid, ...a.slice(a.length - t).map((l) => " " + l)];
  const keep = all.map((l) => l[0] !== " ");
  const out: string[] = [];
  let last = -1;
  all.forEach((l, i) => {
    if (!keep.slice(Math.max(0, i - context), i + context + 1).some(Boolean)) return;
    if (i !== last + 1) out.push("@@");
    out.push(l);
    last = i;
  });
  return out.slice(0, 600).join("\n");
}
