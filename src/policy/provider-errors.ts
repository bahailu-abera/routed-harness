import type { SessionState } from "../context/session-state.js";
import { saveSessionSnapshot } from "../context/session-persist.js";
import type { DecisionRecord, ModelRef } from "../types.js";
import {
  maxProviderRetries,
  providerBackoffMs,
  shouldEscalateHttpStatus,
} from "./provider-limits.js";
import type { Policy } from "./schema.js";

/** Hard daily/billing quotas — do not soft-retry; escalate immediately when routing. */
export function isHardQuotaExhausted(errorText: string): boolean {
  return /daily|quota|credits?|billing|plan limit|exceeded your (free )?quota|usage limit|insufficient_quota/i.test(
    errorText,
  );
}

/** Soft rate limits that may clear after backoff. */
export function isSoftRateLimit(
  status: number | null,
  errorText: string,
): boolean {
  if (status === 429 && !isHardQuotaExhausted(errorText)) return true;
  return /rate.?limit|tokens per minute|\btpm\b|\brpm\b|too many requests/i.test(
    errorText,
  );
}

/** Parse Retry-After (seconds or HTTP-date) from a provider error payload/string. */
export function parseRetryAfterMs(error: unknown, errorText: string): number | null {
  if (error && typeof error === "object") {
    const obj = error as Record<string, unknown>;
    const headers = obj.headers;
    if (headers && typeof headers === "object") {
      const h = headers as Record<string, unknown>;
      const raw =
        h["retry-after"] ?? h["Retry-After"] ?? h["RETRY-AFTER"];
      const parsed = retryAfterValueToMs(raw);
      if (parsed != null) return parsed;
    }
    for (const key of ["retry_after", "retryAfter", "retry_after_ms", "retryAfterMs"]) {
      const parsed = retryAfterValueToMs(obj[key]);
      if (parsed != null) {
        return key.endsWith("Ms") || key.endsWith("_ms") ? Number(obj[key]) : parsed;
      }
    }
  }
  const m = /retry-after["\s:=]+(\d+)/i.exec(errorText);
  if (m?.[1]) return Number(m[1]) * 1000;
  return null;
}

function retryAfterValueToMs(raw: unknown): number | null {
  if (raw == null) return null;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    // Heuristic: values > 1000 are already ms; small values are seconds.
    return raw > 1000 ? raw : raw * 1000;
  }
  if (typeof raw === "string") {
    const asNum = Number(raw.trim());
    if (Number.isFinite(asNum)) return asNum * 1000;
    const when = Date.parse(raw);
    if (!Number.isNaN(when)) return Math.max(0, when - Date.now());
  }
  return null;
}

export function computeBackoffMs(args: {
  policy: Policy;
  retryCount: number;
  error: unknown;
  errorText: string;
}): number {
  const fromHeader = parseRetryAfterMs(args.error, args.errorText);
  if (fromHeader != null && fromHeader > 0) {
    return Math.min(fromHeader, providerBackoffMs(args.policy).max);
  }
  const { base, max } = providerBackoffMs(args.policy);
  const exp = Math.min(max, base * 2 ** Math.max(0, args.retryCount - 1));
  return exp;
}

/**
 * Annotate a decision record with provider HTTP / stopReason failures and,
 * when routing is enabled, escalate after bounded retries.
 *
 * A/B (routing disabled) never marks models unavailable — pin behavior is preserved.
 * Outcomes use `provider_error` so verifier reward=0 is distinguishable from a
 * genuine solve miss after a successful provider call.
 *
 * Mutates durable session fields and writes them to disk so Harbor `--continue`
 * resumes keep retry counters / unavailable models.
 */
export function applyProviderFailureToRecord(args: {
  policy: Policy;
  store: SessionState;
  session_id: string;
  pending: DecisionRecord;
  httpStatus: number | null;
  stopReason: string | null;
  error: unknown;
}): void {
  const { policy, store, session_id, pending, httpStatus, stopReason, error } = args;
  const status =
    httpStatus ??
    (typeof error === "object" &&
    error &&
    "status" in error &&
    typeof (error as { status: unknown }).status === "number"
      ? ((error as { status: number }).status as number)
      : null);

  const errText =
    typeof error === "string"
      ? error
      : error && typeof error === "object"
        ? JSON.stringify(error).slice(0, 500)
        : "";

  const looksFailed =
    stopReason === "error" ||
    (status != null && status >= 400) ||
    /413|429|too large|rate.?limit|tokens per minute|tpm|quota/i.test(errText);

  if (!looksFailed) return;

  pending.outcome = "provider_error";

  if (status != null) {
    pending.errors.push(`provider_http_${status}`);
  } else if (stopReason === "error") {
    pending.errors.push("provider_stop_reason_error");
  }
  if (errText) {
    pending.errors.push(`provider_error_detail:${errText.slice(0, 200)}`);
  }

  const model = pending.authorized.model as ModelRef;
  const escalate =
    status != null
      ? shouldEscalateHttpStatus(policy, status)
      : /413|429|too large|tpm|rate.?limit|quota/i.test(errText);

  if (!escalate) {
    persistDurable(session_id, store);
    return;
  }

  // Pin modes: log only — no automatic model switching.
  if (!pending.authorized.routing_enabled || !store.routing_enabled) {
    pending.errors.push("provider_error_pinned_no_switch");
    persistDurable(session_id, store);
    return;
  }

  const hardQuota = isHardQuotaExhausted(errText);
  if (hardQuota) {
    store.provider_quota_exhausted.add(model);
    store.unavailable_models.add(model);
    store.provider_backoff_until_ms.delete(model);
    pending.errors.push(`provider_quota_exhausted:${model}`);
    persistDurable(session_id, store);
    return;
  }

  // 413 (payload/TPM too large): further retries with the same context rarely help.
  if (status === 413) {
    store.unavailable_models.add(model);
    store.provider_backoff_until_ms.delete(model);
    pending.errors.push(`provider_capacity_blocked:${model}`);
    persistDurable(session_id, store);
    return;
  }

  const prev = store.provider_retry_counts.get(model) ?? 0;
  const next = prev + 1;
  store.provider_retry_counts.set(model, next);
  const maxRetries = maxProviderRetries(policy);
  pending.errors.push(`provider_retry:${next}/${maxRetries}`);

  if (next > maxRetries) {
    store.unavailable_models.add(model);
    store.provider_backoff_until_ms.delete(model);
    pending.errors.push(`provider_retries_exhausted:${model}`);
    persistDurable(session_id, store);
    return;
  }

  if (isSoftRateLimit(status, errText) || status === 429) {
    const delay = computeBackoffMs({
      policy,
      retryCount: next,
      error,
      errorText: errText,
    });
    const until = Date.now() + delay;
    store.provider_backoff_until_ms.set(model, until);
    pending.errors.push(`provider_backoff_ms:${delay}`);
  }

  persistDurable(session_id, store);
}

function persistDurable(session_id: string, store: SessionState): void {
  try {
    saveSessionSnapshot(session_id, store);
  } catch {
    // Persistence must not crash the agent loop; next resume may lose counters.
  }
}
