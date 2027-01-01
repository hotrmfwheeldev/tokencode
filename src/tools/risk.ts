// Heuristic confirmation gate for destructive commands. This is a safety net, NOT a sandbox.
const RULES: [RegExp, string][] = [
  [/\brm\s+(?:\S+\s+)*?(?:-[a-zA-Z]*[rRf]|--recursive|--force)/, "recursive or forced delete"],
  [/\bfind\b.*(?:\s-delete\b|-exec\s+rm\b)/, "bulk delete"],
  [/\bgit\b.*\b(?:reset\s+--hard|clean\b|push\b|branch\s+-D|stash\s+(?:drop|clear)|rebase\b|filter-branch)/, "git history or remote change"],
  [/\bgit\b.*\b(?:checkout\s+(?:--\s|\.|-f|[^-\s]\S*\.[a-z]{1,5}\b)|restore\b(?!.*--staged)|switch\s+(?:-f|--discard))/, "discards uncommitted changes"],
  [/(?:^|[;&|(]\s*)(?:sudo|su|doas)\b/, "privilege escalation"],
  [/\b(?:mkfs\S*|shred|shutdown|reboot|halt|poweroff|truncate)\b|\bdd\b.*\bof=/, "destructive system command"],
  [/\b(?:curl|wget)\b[^|]*\|\s*(?:ba|z|da)?sh\b/, "runs a downloaded script"],
  [/\b(?:chmod|chown)\s+(?:\S+\s+)*?-[a-zA-Z]*R/, "recursive permission change"],
  [/(?:^|[;&|(]\s*)(?:kill|pkill|killall)\b/, "kills processes"],
  [/\b(?:npm|bun|yarn|pnpm|cargo)\s+publish\b/, "publishes a package"],
  [/(?:^|[;&|(]\s*)(?:del|erase|rd|rmdir)\b[^&|]*\s\/[sq]\b/i, "recursive or forced delete"],
  [/\bRemove-Item\b[^;|]*-(?:r|fo)/i, "recursive or forced delete"],
  [/(?:^|[;&|(]\s*)(?:format|diskpart|reg\s+delete|taskkill|Stop-Process)\b/i, "destructive Windows command"],
  [/(?:>{1,2}|\btee\s+(?:-a\s+)?)\s*["']?(?:~|\$HOME|\.\.\/|\/(?!tmp\/|dev\/null))/, "writes outside the project"],
  [/(?:^|[;&|(]\s*)(?:rm|mv|cp|ln)\s+[^;&|]*(?:\s|["'])(?:~|\$HOME|\.\.(?:\/|\s|$)|\/(?!tmp\/))/, "touches files outside the project"],
];
export const riskOf = (command: string): string | null => RULES.find(([re]) => re.test(command))?.[1] ?? null;
