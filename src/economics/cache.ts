import type { ModelRef } from "../types.js";
import { getModelPricing } from "./pricing.js";

export interface CacheEntry {
  session_id: string;
  model: ModelRef;
  provider: string;
  prefix_tokens: number;
  last_compatible_at_ms: number;
  warm: boolean;
}

/** Per-session, per-model cache tracker. Never shares state across sessions. */
export class CacheTracker {
  private readonly entries = new Map<string, CacheEntry>();

  private key(session_id: string, model: ModelRef): string {
    return `${session_id}::${model}`;
  }

  get(session_id: string, model: ModelRef, now = Date.now()): CacheEntry | null {
    const e = this.entries.get(this.key(session_id, model));
    if (!e) return null;
    const pricing = getModelPricing(model);
    const [minH, maxH] = pricing.cache.lifetime_hours_range;
    // Use the short end of the documented range for "still warm" estimates.
    const lifetimeMs = Math.min(minH, maxH) * 3_600_000;
    if (maxH === 0 || (lifetimeMs > 0 && now - e.last_compatible_at_ms > lifetimeMs)) {
      e.warm = false;
    }
    return { ...e };
  }

  recordCall(session_id: string, model: ModelRef, prefix_tokens: number, now = Date.now()): void {
    const provider = model.split("/")[0] ?? "unknown";
    this.entries.set(this.key(session_id, model), {
      session_id,
      model,
      provider,
      prefix_tokens,
      last_compatible_at_ms: now,
      warm: true,
    });
  }

  /** Compaction resets the warm-history estimate for this session (all models). */
  invalidateSession(session_id: string): void {
    for (const [k, e] of this.entries) {
      if (e.session_id === session_id) {
        e.warm = false;
        e.prefix_tokens = 0;
        this.entries.set(k, e);
      }
    }
  }

  clearSession(session_id: string): void {
    for (const k of [...this.entries.keys()]) {
      if (k.startsWith(`${session_id}::`)) this.entries.delete(k);
    }
  }
}

export const globalCacheTracker = new CacheTracker();
