// Single source of truth for system-destructive / blanket-kill command patterns.
// Pure regex constants + pure function — zero imports (leaf module for RSS slimming).
// Consumed by permissions.ts and tools/registeredFileToolGate.ts; do not duplicate.

export const BLANKET_KILL_PATTERNS = [
  /(?:^|[;&|`\n]\s*|\$\(\s*)taskkill(?:\.exe)?\s+.*[\/\-]+im\s+(?:bun|node|deno|python\d*|java|go|cargo|rustc)(?:\.exe)?\b/i,
  /(?:^|[;&|`\n]\s*|\$\(\s*)(?:killall|pkill)\s+(?:-9\s+)?(?:-f\s+)?(?:bun|node|deno|python\d*|java|go|cargo|rustc)\b/i,
  /(?:^|[;&|`\n]\s*|\$\(\s*)Stop-Process\s+.*-(?:Name|ProcessName)\s+(?:bun|node|deno|python\d*|java)\b/i,
];

export const SYSTEM_DESTRUCTIVE_PATTERNS = [
  /rm\s+-rf\s+[\/~]/i,
  /rmdir\s+[\/~]/i,
  /mkfs/i,
  /dd\s+if=/i,
  /:{ *:.+}/,
  /chmod\s+-R\s+777/i,
  /(curl|wget).*\|\s*(ba)?sh/i,
  /eval\(/i,
  /base64\s+-(d|-decode).*\|\s*(ba)?sh/i,
  /Invoke-Expression|iex/i,
  /rmdir\s+\/[sS]\s+\/[qQ]\s+[cC]:\\/i,
  /del\s+\/[fF]\s+\/[sS]\s+\/[qQ]\s+[cC]:\\/i,
  /(shutdown|reboot|halt|poweroff)(\s|$)/i,
  /Remove-Item\s+.*-(Recurse|Force)/i,
  /Format-Volume/i,
  /Initialize-Disk/i,
  /Stop-Process\s+.*-Force/i,
  /Stop-Computer/i,
  ...BLANKET_KILL_PATTERNS,
];

export function isSystemDestructiveCommand(command: string): boolean {
  if (!command || typeof command !== "string") return false;
  return SYSTEM_DESTRUCTIVE_PATTERNS.some((p) => p.test(command));
}
