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
  return /daily|per.day|requestsperday|\brpd\b|insufficient[_ ]quota|credits? exhausted|out of credits|billing disabled|billing required|monthly|payment required/i.test(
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

/** Read nested JSON error bodies (including Google's JSON-in-message format). */
function errorObjects(value: unknown, depth = 0): Record<string, unknown>[] {
  if (depth > 5 || value == null) return [];
  if (typeof value === "string") {
    try { return errorObjects(JSON.parse(value), depth + 1); }
    catch { return []; }
  }
  if (Array.isArray(value)) return value.flatMap((v) => errorObjects(v, depth + 1));
  if (typeof value !== "object") return [];
  const obj = value as Record<string, unknown>;
  return [obj, ...["error", "message", "details", "response", "body"].flatMap((key) =>
    errorObjects(obj[key], depth + 1))];
}

export function providerHttpStatus(error: unknown, text: string): number | null {
  for (const obj of errorObjects(error)) {
    for (const key of ["status", "statusCode", "code"]) {
      const n = Number(obj[key]);
      if (Number.isInteger(n) && n >= 400 && n <= 599) return n;
    }
  }
  const match = /(?:HTTP\s+|status(?:\s+code)?[\s:=]+|^)([45]\d{2})\b/i.exec(text);
  return match ? Number(match[1]) : null;
}

/** HTTP Retry-After is seconds or an HTTP date; explicit *_ms fields are milliseconds. */
export function parseRetryAfterMs(error: unknown, errorText: string): number | null {
  const delays: number[] = [];
  for (const obj of errorObjects(error)) {
    const headers = obj.headers;
    if (headers && typeof headers === "object") {
      const h = headers as Record<string, unknown>;
      const raw = Object.entries(h).find(([key]) => key.toLowerCase() === "retry-after")?.[1];
      const parsed = retryAfterValueToMs(raw);
      if (parsed != null) delays.push(parsed);
    }
    for (const key of ["retry_after", "retryAfter", "retry_after_ms", "retryAfterMs"]) {
      const raw = obj[key];
      if (raw == null) continue;
      const parsed = key.endsWith("Ms") || key.endsWith("_ms")
        ? (Number.isFinite(Number(raw)) && Number(raw) >= 0 ? Number(raw) : null)
        : retryAfterValueToMs(raw);
      if (parsed != null) delays.push(parsed);
    }
    if (typeof obj.retryDelay === "string" && /^\d+(?:\.\d+)?s$/.test(obj.retryDelay)) {
      delays.push(Number(obj.retryDelay.slice(0, -1)) * 1000);
    }
  }
  const match = /retry-after["\s:=]+(\d+(?:\.\d+)?)/i.exec(errorText);
  if (match?.[1]) delays.push(Number(match[1]) * 1000);
  return delays.length ? Math.max(...delays) : null;
}

function retryAfterValueToMs(raw: unknown): number | null {
  if (raw == null) return null;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw >= 0 ? raw * 1000 : null;
  }
  if (typeof raw === "string") {
    const asNum = Number(raw.trim());
    if (Number.isFinite(asNum)) return asNum >= 0 ? asNum * 1000 : null;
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
    return fromHeader;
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
  const errText = typeof error === "string" ? error : error ? JSON.stringify(error) : "";
  const status = httpStatus != null && httpStatus >= 400
    ? httpStatus : providerHttpStatus(error, errText) ?? httpStatus;

  const looksFailed =
    stopReason === "error" ||
    (status != null && status >= 400) ||
    /413|429|503|too large|rate.?limit|tokens per minute|tpm|quota/i.test(errText);

  const model = pending.authorized.model as ModelRef;
  if (!looksFailed) {
    store.provider_retry_counts.delete(model);
    store.provider_backoff_until_ms.delete(model);
    return;
  }

  pending.outcome = "provider_error";
  if (pending.compatibility && status != null && status >= 400) pending.compatibility.response_status = status;

  if (status != null && status >= 400) {
    pending.errors.push(`provider_http_${status}`);
  } else if (stopReason === "error") {
    pending.errors.push("provider_stop_reason_error");
  }
  // Avoid recording raw error bodies: they can contain credentials or request data.

  const hardQuota = isHardQuotaExhausted(errText);
  const capacity = status === 413 || /request too large|payload too large/i.test(errText);
  const authFailed = status === 401 || status === 403;
  const escalate = hardQuota || capacity || authFailed ||
    (status != null && status >= 400
      ? shouldEscalateHttpStatus(policy, status)
      : /413|429|503|too large|tpm|rate.?limit|quota/i.test(errText));

  if (!escalate) {
    pending.errors.push("provider_non_retryable");
    persistDurable(session_id, store);
    return;
  }

  // Pin modes: log only — no automatic model switching.
  if (!pending.authorized.routing_enabled || !store.routing_enabled) {
    pending.errors.push("provider_error_pinned_no_switch");
    persistDurable(session_id, store);
    return;
  }

  if (hardQuota) {
    store.provider_quota_exhausted.add(model);
    store.unavailable_models.add(model);
    store.provider_backoff_until_ms.delete(model);
    pending.errors.push(`provider_quota_exhausted:${model}`);
    persistDurable(session_id, store);
    return;
  }

  // Auth or oversized request: retries cannot repair credentials or the payload.
  if (authFailed || capacity) {
    store.unavailable_models.add(model);
    store.provider_backoff_until_ms.delete(model);
    pending.errors.push(`${authFailed ? "provider_auth_blocked" : "provider_capacity_blocked"}:${model}`);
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

  {
    const delay = computeBackoffMs({
      policy,
      retryCount: next,
      error,
      errorText: errText,
    });
    if (delay > providerBackoffMs(policy).max) {
      store.unavailable_models.add(model);
      store.provider_backoff_until_ms.delete(model);
      pending.errors.push(`provider_retry_after_exceeds_budget:${model}`);
      persistDurable(session_id, store);
      return;
    }
    const until = Date.now() + delay;
    store.provider_backoff_until_ms.set(model, until);
    pending.errors.push(`provider_backoff_ms:${delay}`);
  }

  persistDurable(session_id, store);
}

function persistDurable(session_id: string, store: SessionState): void {
  saveSessionSnapshot(session_id, store);
}
