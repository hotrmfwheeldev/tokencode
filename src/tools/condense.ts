// Command output is prompt the model must process, so remove noise before it gets there.
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const NOISY = /\b(test|build|tsc|lint|check|install|pytest|jest|vitest|cargo|make|gradle|mvn|npm|pnpm|yarn|bun)\b/;
const VIEWING = /(?:^|[;&|]\s*)(?:cat|sed|head|tail|grep|rg|awk|diff|git\s+(?:diff|show|log))\b/;
const PASSED = /^\s*(?:✓|✔|\(pass\)|PASS\s|ok \d+\b|test .+ \.\.\. ok$)/;
const IMPORTANT = /error|fail|expect|assert|exception|panic|warn/i;

export function condense(command: string, output: string): string {
  const text = output.replace(ANSI, "").replace(/\r\n/g, "\n").replace(/[^\n]*\r/g, "");
  // Never rewrite short output, or output the model is reading as file content.
  if (text.length < 1500 || !NOISY.test(command) || VIEWING.test(command)) return text;
  const lines = text.split("\n"), kept: string[] = [];
  let passed = 0;
  const shape = (l: string) => l.replace(/\d+/g, "#");
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (PASSED.test(l)) { passed++; continue; }
    let j = i + 1;
    if (l.trim() && !IMPORTANT.test(l)) while (j < lines.length && shape(lines[j]!) === shape(l)) j++;
    if (j - i >= 5) { kept.push(l, `[${j - i - 2} similar lines]`, lines[j - 1]!); i = j - 1; }
    else kept.push(l);
  }
  if (passed) kept.unshift(`[${passed} passing-test lines omitted]`);
  return kept.join("\n");
}
