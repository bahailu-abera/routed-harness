import type { ModelRef } from "../types.js";
import type { Policy } from "./schema.js";

/** True when estimated context would exceed the model's configured token limit. */
export function contextExceedsProviderLimit(
  policy: Policy,
  model: ModelRef,
  contextTokens: number | null | undefined,
): boolean {
  if (contextTokens == null || contextTokens <= 0) return false;
  const limit = policy.provider_limits?.[model]?.max_context_tokens;
  if (limit == null || limit <= 0) return false;
  return contextTokens > limit;
}

export function providerLimitFor(
  policy: Policy,
  model: ModelRef,
): number | null {
  const limit = policy.provider_limits?.[model]?.max_context_tokens;
  return limit != null && limit > 0 ? limit : null;
}

/** HTTP statuses that should trigger capacity / rate-limit handling. */
export function isProviderCapacityStatus(status: number | null | undefined): boolean {
  return status === 413 || status === 429;
}

export function shouldEscalateHttpStatus(
  policy: Policy,
  status: number | null | undefined,
): boolean {
  if (status == null) return false;
  const list = policy.provider_error_handling.escalate_http_statuses;
  return list.includes(status);
}

export function maxProviderRetries(policy: Policy): number {
  return policy.provider_error_handling.max_retries_per_model;
}

export function providerBackoffMs(policy: Policy): { base: number; max: number } {
  const h = policy.provider_error_handling;
  return {
    base: h.base_backoff_ms ?? 1000,
    max: h.max_backoff_ms ?? 30_000,
  };
}
