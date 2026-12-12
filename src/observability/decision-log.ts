import { appendFileSync, mkdirSync, existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { DecisionRecord } from "../types.js";

export class DecisionLog {
  constructor(private readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
  }

  append(record: DecisionRecord): void {
    // Strip any accidental credential-like keys from raw usage.
    const safe = structuredClone(record);
    if (safe.actual_usage?.raw) {
      for (const k of Object.keys(safe.actual_usage.raw)) {
        if (/key|token|secret|password|authorization/i.test(k) && !/tokens?$/i.test(k)) {
          delete safe.actual_usage.raw[k];
        }
      }
    }
    appendFileSync(this.path, `${JSON.stringify(safe)}\n`, "utf8");
  }

  /** Rebuild a session's decisions from durable JSONL, not the current process. */
  readSession(sessionId: string): DecisionRecord[] {
    if (!existsSync(this.path)) return [];
    const records = new Map<string, DecisionRecord>();
    for (const line of readFileSync(this.path, "utf8").split("\n")) {
      if (!line.trim()) continue;
      const record = JSON.parse(line) as DecisionRecord;
      if (record.session_id === sessionId) records.set(record.decision_id, record);
    }
    return [...records.values()];
  }

  static defaultPath(taskId = "local"): string {
    const dir = process.env.COPPERLINE_TRACES_DIR ?? resolve(process.cwd(), "traces");
    return resolve(dir, `${taskId}.jsonl`);
  }
}
