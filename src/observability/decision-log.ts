import { appendFileSync, mkdirSync } from "node:fs";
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

  static defaultPath(taskId = "local"): string {
    const dir = process.env.COPPERLINE_TRACES_DIR ?? resolve(process.cwd(), "traces");
    return resolve(dir, `${taskId}.jsonl`);
  }
}
