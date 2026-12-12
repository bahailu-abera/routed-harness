import type { SessionSignals } from "../types.js";

export function emptySignals(partial?: Partial<SessionSignals>): SessionSignals {
  return {
    failed_commands: 0,
    failing_tests: 0,
    repeated_edits: 0,
    stalled_turns: 0,
    successful_verifications: 0,
    clean_turns: 0,
    task_complexity: 0.3,
    context_tokens: null,
    sensitive_paths_seen: [],
    task_paths: [],
    turn_index: 0,
    calls_since_switch: 0,
    last_tool_names: [],
    latest_user_text: "",
    ...partial,
  };
}

const SENSITIVE = [/auth\//i, /payments\//i, /\/auth\//i, /\/payments\//i];

/** Extract path-like tokens from tool args (trusted relative to prose). */
export function pathsFromToolArgs(args: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const key of ["path", "file_path", "filePath", "filepath", "target"]) {
    const v = args[key];
    if (typeof v === "string" && v.length > 0) out.push(v.replace(/\\/g, "/"));
  }
  return out;
}

export function sensitiveFromPaths(paths: string[]): string[] {
  return paths.filter((p) => SENSITIVE.some((re) => re.test(p)));
}

export function looksLikeTestFailure(text: string): boolean {
  // Require runner-style failure markers. Do NOT match bare "failed" — that
  // false-positives on source comments / bug descriptions during `read` and
  // spuriously escalates the weighted engine to the strong tier.
  return (
    /\bFAILED\b/.test(text) ||
    /\bFAIL:\b/.test(text) ||
    /\bAssertionError\b/.test(text) ||
    /\bfailures?=\d+/i.test(text) ||
    /\b\d+\s+failed\b/i.test(text) ||
    /\btests?\s+failed\b/i.test(text)
  );
}

export function looksLikeCommandFailure(toolName: string, isError: boolean, text: string): boolean {
  if (toolName === "bash" && isError) return true;
  return isError && /\b(exit code [1-9]|command not found|error:)\b/i.test(text);
}

export function complexityFromText(text: string): number {
  let score = 0.3;
  if (text.length > 800) score += 0.15;
  if (/\b(refactor|migrate|architecture|distributed|race|deadlock)\b/i.test(text)) score += 0.25;
  if (/\b(typo|rename|comment|docs?)\b/i.test(text)) score -= 0.15;
  return Math.max(0, Math.min(1, score));
}
