import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { emptySignals } from "../engines/signals.js";
import type { ModelRef, SessionSignals } from "../types.js";
import type { SessionState, ChildUsageRollup } from "./session-state.js";

export interface PersistedSessionSnapshot {
  schema_version: "1.0.0";
  session_id: string;
  task_id: string;
  previous_model: ModelRef | null;
  previous_tier: number | null;
  routing_enabled: boolean;
  spend_usd: number;
  unavailable_models: ModelRef[];
  provider_retry_counts: Record<string, number>;
  provider_backoff_until_ms: Record<string, number>;
  provider_quota_exhausted: ModelRef[];
  signals: SessionSignals;
  started_at_ms?: number;
  edit_paths?: Record<string, number>;
  child_rollups?: ChildUsageRollup[];
  updated_at: string;
}

export function sessionStatePath(session_id: string): string {
  const dir = process.env.COPPERLINE_TRACES_DIR ?? resolve(process.cwd(), "traces");
  return resolve(dir, `${session_id}.state.json`);
}

export function loadSessionSnapshot(session_id: string): PersistedSessionSnapshot | null {
  const path = sessionStatePath(session_id);
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as PersistedSessionSnapshot;
    if (!raw || raw.session_id !== session_id) return null;
    return raw;
  } catch {
    return null;
  }
}

export function saveSessionSnapshot(session_id: string, state: SessionState): void {
  const path = sessionStatePath(session_id);
  mkdirSync(dirname(path), { recursive: true });
  const snap: PersistedSessionSnapshot = {
    schema_version: "1.0.0",
    session_id,
    task_id: state.task_id,
    previous_model: state.previous_model,
    previous_tier: state.previous_tier,
    routing_enabled: state.routing_enabled,
    spend_usd: state.spend_usd,
    unavailable_models: [...state.unavailable_models],
    provider_retry_counts: Object.fromEntries(state.provider_retry_counts),
    provider_backoff_until_ms: Object.fromEntries(state.provider_backoff_until_ms),
    provider_quota_exhausted: [...state.provider_quota_exhausted],
    signals: { ...state.signals },
    started_at_ms: state.started_at_ms,
    edit_paths: Object.fromEntries(state.edit_paths),
    child_rollups: state.child_rollups,
    updated_at: new Date().toISOString(),
  };
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(snap, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, path);
}

/** Apply a disk snapshot onto a fresh in-memory session (same session_id only). */
export function hydrateSessionState(
  state: SessionState,
  snap: PersistedSessionSnapshot,
): void {
  if (snap.task_id) state.task_id = snap.task_id;
  state.started_at_ms = snap.started_at_ms ?? state.started_at_ms;
  state.edit_paths = new Map(Object.entries(snap.edit_paths ?? {}));
  state.child_rollups = snap.child_rollups ?? [];
  state.previous_model = snap.previous_model;
  state.previous_tier = snap.previous_tier;
  state.routing_enabled = snap.routing_enabled;
  state.spend_usd = snap.spend_usd;
  state.unavailable_models = new Set(snap.unavailable_models ?? []);
  state.provider_retry_counts = new Map(
    Object.entries(snap.provider_retry_counts ?? {}),
  );
  state.provider_backoff_until_ms = new Map(
    Object.entries(snap.provider_backoff_until_ms ?? {}).map(([k, v]) => [k, Number(v)]),
  );
  state.provider_quota_exhausted = new Set(snap.provider_quota_exhausted ?? []);
  state.signals = {
    ...emptySignals(),
    ...(snap.signals ?? {}),
  };
}

export function maxBackoffRemainingMs(state: SessionState, now = Date.now()): number {
  let max = 0;
  for (const until of state.provider_backoff_until_ms.values()) {
    max = Math.max(max, until - now);
  }
  return Math.max(0, max);
}
