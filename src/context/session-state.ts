import type { DecisionRecord, ModelRef, NormalizedUsage, SessionSignals } from "../types.js";
import { emptySignals } from "../engines/signals.js";
import {
  hydrateSessionState,
  loadSessionSnapshot,
  saveSessionSnapshot,
} from "./session-persist.js";

export interface ChildUsageRollup {
  task_id: string;
  model: ModelRef | null;
  latency_ms: number | null;
  estimated_cost_usd: number | null;
  usage: NormalizedUsage | null;
  decisions: number;
}

export interface SessionState {
  signals: SessionSignals;
  previous_model: ModelRef | null;
  previous_tier: number | null;
  routing_enabled: boolean;
  records: DecisionRecord[];
  pending: DecisionRecord | null;
  pending_started_at_ms: number | null;
  edit_paths: Map<string, number>;
  started_at_ms: number;
  task_id: string;
  spend_usd: number;
  child_rollups: ChildUsageRollup[];
  deferred_target: ModelRef | null;
  unavailable_models: Set<ModelRef>;
  /** Bounded HTTP 429/413 retries observed per model before escalation. */
  provider_retry_counts: Map<ModelRef, number>;
  /** Earliest time (epoch ms) a model may be retried after a soft 429. */
  provider_backoff_until_ms: Map<ModelRef, number>;
  /** Models that hit a hard daily/billing quota — do not soft-retry. */
  provider_quota_exhausted: Set<ModelRef>;
  /** Last provider HTTP status from after_provider_response (for the pending call). */
  last_provider_http_status: number | null;
}

function emptyState(task_id: string): SessionState {
  return {
    signals: emptySignals(),
    previous_model: null,
    previous_tier: null,
    routing_enabled: process.env.COPPERLINE_ROUTING !== "off",
    records: [],
    pending: null,
    pending_started_at_ms: null,
    edit_paths: new Map(),
    started_at_ms: Date.now(),
    task_id,
    spend_usd: 0,
    child_rollups: [],
    deferred_target: null,
    unavailable_models: new Set(),
    provider_retry_counts: new Map(),
    provider_backoff_until_ms: new Map(),
    provider_quota_exhausted: new Set(),
    last_provider_http_status: null,
  };
}

/**
 * Per-session router state. Intentionally keyed by session_id so one session's
 * policy/dwell/signals cannot affect another (pooled-policy-leak regression).
 *
 * Harbor `--continue` starts a new Node process; durable fields are reloaded from
 * disk so retry counters / unavailable models survive across resumes.
 */
export class SessionStore {
  private readonly bySession = new Map<string, SessionState>();

  getOrCreate(session_id: string, task_id = session_id): SessionState {
    let s = this.bySession.get(session_id);
    if (!s) {
      s = emptyState(task_id);
      const snap = loadSessionSnapshot(session_id);
      if (snap) {
        hydrateSessionState(s, snap);
      }
      this.bySession.set(session_id, s);
    }
    return s;
  }

  /** Persist durable routing fields for this session (safe across process restarts). */
  persist(session_id: string): void {
    const s = this.bySession.get(session_id);
    if (!s) return;
    saveSessionSnapshot(session_id, s);
  }

  hasLeak(sessionA: string, sessionB: string): boolean {
    const a = this.bySession.get(sessionA);
    const b = this.bySession.get(sessionB);
    if (!a || !b) return false;
    return (
      a.signals === b.signals ||
      a.records === b.records ||
      a.unavailable_models === b.unavailable_models ||
      a.provider_retry_counts === b.provider_retry_counts ||
      a.provider_backoff_until_ms === b.provider_backoff_until_ms ||
      a.provider_quota_exhausted === b.provider_quota_exhausted ||
      a.child_rollups === b.child_rollups
    );
  }

  clear(session_id: string): void {
    this.bySession.delete(session_id);
  }
}

export const globalSessionStore = new SessionStore();
