/** Bounded child Pi process; the Harbor Python guard additionally kills detached descendants. */
import { spawn } from "node:child_process";

export interface BoundedChildResult {
  stdout: string;
  stderr: string;
  code: number | null;
  termination?: string;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export function runBoundedChild(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal },
): Promise<BoundedChildResult> {
  const guard = options.env.COPPERLINE_EXECUTION_GUARD;
  const maxBytes = positiveInt(options.env.COPPERLINE_SUBTASK_MAX_OUTPUT_BYTES, 128 * 1024);
  const timeoutMs = positiveInt(options.env.COPPERLINE_SUBTASK_TIMEOUT_SECONDS, 180) * 1000;
  const detached = process.platform !== "win32";
  if (options.signal?.aborted) {
    return Promise.resolve({ stdout: "", stderr: "Subtask cancelled", code: 130, termination: "cancelled" });
  }
  return new Promise((resolvePromise) => {
    const child = spawn(guard ? "python3" : command,
      guard ? [guard, "child", "--", command, ...args] : args, {
        cwd: options.cwd, env: options.env, detached,
        stdio: ["ignore", "pipe", "pipe"],
      });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let bytes = 0;
    let termination: string | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let finished = false;
    const sendSignal = (sig: NodeJS.Signals) => {
      if (child.pid == null) return;
      try {
        if (detached) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch { /* the process may already have exited */ }
    };
    const stop = (reason: string) => {
      if (termination) return;
      termination = reason;
      sendSignal("SIGTERM");
      // Give the Python supervisor enough time to terminate nested processes.
      killTimer = setTimeout(() => sendSignal("SIGKILL"), 2000);
    };
    const cancel = () => stop("cancelled");
    const timer = setTimeout(() => stop("timeout"), timeoutMs + (guard ? 3000 : 0));
    const finish = (code: number | null, startupError?: string) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", cancel);
      let exitCode = code;
      if (termination === "timeout") exitCode = 124;
      else if (termination === "output_limit") exitCode = 125;
      else if (termination === "cancelled") exitCode = 130;
      else if (startupError) exitCode = 127;
      // Child guard exit codes are meaningful even if our own limit did not fire.
      const reason = termination ?? (guard && code === 124 ? "timeout" : guard && code === 125 ? "output_limit" : undefined);
      const note = startupError ?? (reason ? `Copperline subtask terminated: ${reason}` : "");
      const stderr = Buffer.concat(err).toString("utf8");
      resolvePromise({ stdout: Buffer.concat(out).toString("utf8"),
        stderr: [stderr, note].filter(Boolean).join("\n"), code: exitCode,
        ...(reason ? { termination: reason } : {}) });
    };
    const capture = (dst: Buffer[], chunk: Buffer) => {
      const remaining = Math.max(0, maxBytes - bytes);
      const kept = chunk.subarray(0, remaining);
      if (kept.length) {
        // Copy the slice so a larger underlying chunk is not retained in memory.
        dst.push(Buffer.from(kept));
        bytes += kept.length;
      }
      if (chunk.length > remaining) stop("output_limit");
    };
    child.stdout.on("data", (d: Buffer) => capture(out, d));
    child.stderr.on("data", (d: Buffer) => capture(err, d));
    child.once("error", (error) => finish(127, error.message));
    child.once("close", (code) => finish(code));
    options.signal?.addEventListener("abort", cancel, { once: true });
    if (options.signal?.aborted) cancel();
  });
}
