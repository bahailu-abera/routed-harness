import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CacheTracker } from "../src/economics/cache.js";
import { emptySignals, looksLikeTestFailure } from "../src/engines/signals.js";
import { createEngine } from "../src/engines/weighted.js";
import {
  applyProviderFailureToRecord,
  isHardQuotaExhausted,
  parseRetryAfterMs,
} from "../src/policy/provider-errors.js";
import { contextExceedsProviderLimit } from "../src/policy/provider-limits.js";
import { enforcePolicy } from "../src/policy/enforce.js";
import { loadPolicy, resetPolicyCache } from "../src/policy/load.js";
import { decide } from "../src/router/decide.js";
import type { CostEstimate, DecisionRecord, EngineRecommendation } from "../src/types.js";
import { SessionStore } from "../src/context/session-state.js";

const configDir = resolve(process.cwd(), "tests/fixtures/legacy-config");
const originalTracesDir = process.env.COPPERLINE_TRACES_DIR;
let tracesDir: string | null = null;

beforeEach(() => {
  resetPolicyCache();
  tracesDir = mkdtempSync(join(tmpdir(), "copperline-traces-"));
  process.env.COPPERLINE_TRACES_DIR = tracesDir;
});

afterEach(() => {
  if (originalTracesDir === undefined) delete process.env.COPPERLINE_TRACES_DIR;
  else process.env.COPPERLINE_TRACES_DIR = originalTracesDir;
  if (tracesDir) rmSync(tracesDir, { recursive: true, force: true });
  tracesDir = null;
});

const zeroCost: CostEstimate = {
  stay_usd: 0.01,
  switch_usd: 0.02,
  premium_usd: 0,
  prefix_tokens: 1000,
  cache_warm: false,
  cache_age_ms: null,
  stay_assumes_cache_read: false,
  switch_assumes_cache_write: false,
  notes: [],
};

const economyRec: EngineRecommendation = {
  model: "groq/openai/gpt-oss-20b",
  effort: "low",
  confidence: 0.9,
  reasoning: "test",
  supporting_signals: ["low_score_economy"],
  suggested_tier: 1,
};

function basePending(routing_enabled: boolean): DecisionRecord {
  return {
    schema_version: "1.0.0",
    task_id: "t",
    session_id: "s",
    decision_id: "d",
    parent_id: null,
    turn_index: 1,
    ts: new Date().toISOString(),
    engine_name: "weighted",
    engine_version: "1.0.0",
    policy_version: "1.0.0",
    signals: emptySignals(),
    recommendation: economyRec,
    previous_model: "groq/openai/gpt-oss-20b",
    authorized: {
      model: "groq/openai/gpt-oss-20b",
      effort: "low",
      tier: 1,
      rules_applied: [],
      engine: economyRec,
      cost: zeroCost,
      switched: false,
      routing_enabled,
      explanation: "test",
    },
    actual_provider: "groq",
    actual_model: "openai/gpt-oss-20b",
    actual_usage: null,
    estimated_cost_usd: null,
    latency_ms: 10,
    errors: [],
    outcome: null,
  };
}

describe("test-failure signal hygiene", () => {
  it("does not treat source comments containing 'failed' as a test failure", () => {
    expect(
      looksLikeTestFailure(
        "when the client disconnects, subsequent state updates failed to persist",
      ),
    ).toBe(false);
    expect(looksLikeTestFailure("FAILED tests/foo.py::test_bar")).toBe(true);
    expect(looksLikeTestFailure("3 failed, 10 passed")).toBe(true);
  });
});

describe("provider token limits", () => {
  it("detects Groq context over the configured 8k ceiling", () => {
    const policy = loadPolicy(configDir);
    expect(contextExceedsProviderLimit(policy, "groq/openai/gpt-oss-20b", 8000)).toBe(
      false,
    );
    expect(contextExceedsProviderLimit(policy, "groq/openai/gpt-oss-20b", 8001)).toBe(
      true,
    );
    expect(contextExceedsProviderLimit(policy, "google/gemini-3.8-flash", 50_000)).toBe(
      false,
    );
  });

  it("escalates to Gemini when routing is on and Groq cannot fit context", () => {
    const policy = loadPolicy(configDir);
    const result = enforcePolicy({
      policy,
      recommendation: economyRec,
      signals: emptySignals({ context_tokens: 13_000 }),
      previous_model: "groq/openai/gpt-oss-20b",
      previous_tier: 1,
      cost: zeroCost,
      routing_enabled: true,
    });
    expect(result.blocked).toBe(false);
    expect(result.model).toBe("google/gemini-3.8-flash");
    expect(result.rules_applied.some((r) => r.includes("provider_context_limit"))).toBe(
      true,
    );
    expect(result.rules_applied).toContain("escalated_for_context_or_provider_error");
  });

  it("keeps the pinned model when routing is off (A/B)", () => {
    const policy = loadPolicy(configDir);
    const result = enforcePolicy({
      policy,
      recommendation: economyRec,
      signals: emptySignals({ context_tokens: 50_000 }),
      previous_model: null,
      previous_tier: null,
      cost: zeroCost,
      routing_enabled: false,
    });
    expect(result.model).toBe(policy.pinned_when_disabled);
    expect(result.rules_applied).toContain("routing_disabled");
  });

  it("decide() escalates oversized Groq context under weighted routing", () => {
    const policy = loadPolicy(configDir);
    const { authorized, record } = decide({
      policy,
      engine: createEngine("weighted"),
      signals: emptySignals({
        context_tokens: 13_000,
        task_complexity: 0.2,
        calls_since_switch: 99,
      }),
      session_id: "lim1",
      task_id: "t",
      previous_model: "groq/openai/gpt-oss-20b",
      previous_tier: 1,
      routing_enabled: true,
      tracker: new CacheTracker(),
    });
    expect(authorized.model).toBe("google/gemini-3.8-flash");
    // Informational note from applyContinuationDeferral — not a failure.
    expect(
      record.errors.every((e) => e.startsWith("cross_provider_switch:")),
    ).toBe(true);
  });
});

describe("provider HTTP error logging", () => {
  it("records provider_error on HTTP 413 and blocks Groq for later routing", () => {
    const policy = loadPolicy(configDir);
    const store = new SessionStore().getOrCreate("s1");
    store.routing_enabled = true;
    const pending = basePending(true);
    applyProviderFailureToRecord({
      policy,
      store,
      session_id: "s1",
      pending,
      httpStatus: 413,
      stopReason: "error",
      error: null,
    });
    expect(pending.outcome).toBe("provider_error");
    expect(pending.errors).toContain("provider_http_413");
    expect(pending.errors.some((e) => e.startsWith("provider_capacity_blocked:"))).toBe(
      true,
    );
    expect(store.unavailable_models.has("groq/openai/gpt-oss-20b")).toBe(true);
  });

  it("retries 429 up to max before marking unavailable", () => {
    const policy = loadPolicy(configDir);
    const store = new SessionStore().getOrCreate("s2");
    store.routing_enabled = true;
    const max = policy.provider_error_handling.max_retries_per_model;

    for (let i = 1; i <= max; i++) {
      const pending = basePending(true);
      applyProviderFailureToRecord({
        policy,
        store,
        session_id: "s2",
        pending,
        httpStatus: 429,
        stopReason: "error",
        error: null,
      });
      expect(pending.errors).toContain(`provider_retry:${i}/${max}`);
      expect(store.unavailable_models.has("groq/openai/gpt-oss-20b")).toBe(false);
      expect(pending.errors.some((e) => e.startsWith("provider_backoff_ms:"))).toBe(true);
    }

    const last = basePending(true);
    applyProviderFailureToRecord({
      policy,
      store,
      session_id: "s2",
      pending: last,
      httpStatus: 429,
      stopReason: "error",
      error: null,
    });
    expect(store.unavailable_models.has("groq/openai/gpt-oss-20b")).toBe(true);
    expect(last.errors.some((e) => e.startsWith("provider_retries_exhausted:"))).toBe(
      true,
    );
  });

  it("does not auto-switch when routing/pin mode is off", () => {
    const policy = loadPolicy(configDir);
    const store = new SessionStore().getOrCreate("s3");
    store.routing_enabled = false;
    const pending = basePending(false);
    applyProviderFailureToRecord({
      policy,
      store,
      session_id: "s3",
      pending,
      httpStatus: 413,
      stopReason: "error",
      error: null,
    });
    expect(pending.outcome).toBe("provider_error");
    expect(pending.errors).toContain("provider_error_pinned_no_switch");
    expect(store.unavailable_models.size).toBe(0);
  });

  it("distinguishes hard daily quota from soft 429 rate limits", () => {
    expect(isHardQuotaExhausted("Rate limit exceeded: TPM")).toBe(false);
    expect(isHardQuotaExhausted("You exceeded your daily quota")).toBe(true);
    const policy = loadPolicy(configDir);
    const store = new SessionStore().getOrCreate("s-quota");
    store.routing_enabled = true;
    const pending = basePending(true);
    applyProviderFailureToRecord({
      policy,
      store,
      session_id: "s-quota",
      pending,
      httpStatus: 429,
      stopReason: "error",
      error: { message: "insufficient_quota: daily limit" },
    });
    expect(pending.errors.some((e) => e.startsWith("provider_quota_exhausted:"))).toBe(
      true,
    );
    expect(store.unavailable_models.has("groq/openai/gpt-oss-20b")).toBe(true);
    expect(store.provider_retry_counts.get("groq/openai/gpt-oss-20b") ?? 0).toBe(0);
  });

  it("honors Retry-After when computing soft-429 backoff", () => {
    expect(parseRetryAfterMs({ headers: { "retry-after": "7" } }, "")).toBe(7000);
    const policy = loadPolicy(configDir);
    const store = new SessionStore().getOrCreate("s-ra");
    store.routing_enabled = true;
    const pending = basePending(true);
    applyProviderFailureToRecord({
      policy,
      store,
      session_id: "s-ra",
      pending,
      httpStatus: 429,
      stopReason: "error",
      error: { headers: { "Retry-After": "5" } },
    });
    expect(pending.errors).toContain("provider_backoff_ms:5000");
    const until = store.provider_backoff_until_ms.get("groq/openai/gpt-oss-20b");
    expect(until).toBeGreaterThan(Date.now());
  });
});

describe("consecutive 429s across Harbor-style process resumes", () => {
  it("preserves retry counters and escalates after exhaustion across SessionStore restarts", () => {
    const policy = loadPolicy(configDir);
    const sid = "sess-consec-429";
    const max = policy.provider_error_handling.max_retries_per_model;
    const groq = "groq/openai/gpt-oss-20b";

    // Attempt 1 (first Pi process)
    {
      const store = new SessionStore().getOrCreate(sid, sid);
      store.routing_enabled = true;
      store.signals.turn_index = 3;
      const pending = basePending(true);
      applyProviderFailureToRecord({
        policy,
        store,
        session_id: sid,
        pending,
        httpStatus: 429,
        stopReason: "error",
        error: null,
      });
      expect(pending.errors).toContain(`provider_retry:1/${max}`);
      expect(store.provider_retry_counts.get(groq)).toBe(1);
    }

    // Attempt 2 — new process, same session id (Harbor --continue)
    {
      const store = new SessionStore().getOrCreate(sid, sid);
      expect(store.provider_retry_counts.get(groq)).toBe(1);
      expect(store.signals.turn_index).toBe(3);
      const pending = basePending(true);
      applyProviderFailureToRecord({
        policy,
        store,
        session_id: sid,
        pending,
        httpStatus: 429,
        stopReason: "error",
        error: null,
      });
      expect(pending.errors).toContain(`provider_retry:2/${max}`);
      expect(pending.errors).not.toContain(`provider_retry:1/${max}`);
    }

    // Attempt 3 — exhaust and mark unavailable
    {
      const store = new SessionStore().getOrCreate(sid, sid);
      expect(store.provider_retry_counts.get(groq)).toBe(2);
      const pending = basePending(true);
      applyProviderFailureToRecord({
        policy,
        store,
        session_id: sid,
        pending,
        httpStatus: 429,
        stopReason: "error",
        error: null,
      });
      expect(pending.errors.some((e) => e.startsWith("provider_retries_exhausted:"))).toBe(
        true,
      );
      expect(store.unavailable_models.has(groq)).toBe(true);
    }

    // Attempt 4 — fresh process loads unavailable and policy authorizes Gemini
    {
      const store = new SessionStore().getOrCreate(sid, sid);
      expect(store.unavailable_models.has(groq)).toBe(true);
      const { authorized } = decide({
        policy,
        engine: createEngine("weighted"),
        signals: emptySignals({
          context_tokens: 2000,
          task_complexity: 0.2,
          calls_since_switch: 99,
          turn_index: store.signals.turn_index + 1,
        }),
        session_id: sid,
        task_id: sid,
        previous_model: groq,
        previous_tier: 1,
        routing_enabled: true,
        tracker: new CacheTracker(),
        unavailable_models: store.unavailable_models,
      });
      expect(authorized.model).toBe("google/gemini-3.8-flash");
      expect(authorized.rules_applied.some((r) => r.includes("fallback_to:"))).toBe(true);
    }
  });

  it("keeps session isolation: one session's 429s do not poison another", () => {
    const policy = loadPolicy(configDir);
    const store = new SessionStore();
    const a = store.getOrCreate("iso-a");
    const b = store.getOrCreate("iso-b");
    a.routing_enabled = true;
    b.routing_enabled = true;
    applyProviderFailureToRecord({
      policy,
      store: a,
      session_id: "iso-a",
      pending: basePending(true),
      httpStatus: 429,
      stopReason: "error",
      error: null,
    });
    expect(a.provider_retry_counts.get("groq/openai/gpt-oss-20b")).toBe(1);
    expect(b.provider_retry_counts.size).toBe(0);
    expect(store.hasLeak("iso-a", "iso-b")).toBe(false);
  });
});

 describe("provider error regression", () => {
  it("recognizes nested Pi errorMessage daily quota without a retry", () => {
    const policy = loadPolicy(configDir);
    const store = new SessionStore().getOrCreate("daily-quota");
    store.routing_enabled = true;
    const pending = basePending(true);
    applyProviderFailureToRecord({ policy, store, session_id: "daily-quota", pending,
      httpStatus: null, stopReason: "error", error: { message: JSON.stringify({error: {
        code: 429, message: "Generate content requests per day limit exceeded on Free Tier" }}) } });
    expect(pending.errors).toContain("provider_http_429");
    expect(store.provider_quota_exhausted.has(pending.authorized.model)).toBe(true);
    expect(store.provider_retry_counts.size).toBe(0);
  });
  it("does not mistake per-minute quota for daily quota", () => {
    expect(isHardQuotaExhausted("Quota exceeded for tokens per minute")).toBe(false);
  });
  it("interprets large retry-after numbers as seconds", () => {
    expect(parseRetryAfterMs({headers: {"retry-after": 1200}}, "")).toBe(1200000);
    expect(parseRetryAfterMs({retry_after_ms: 1200}, "")).toBe(1200);
  });
  it("does not retry earlier than the provider requested", () => {
    const policy = loadPolicy(configDir);
    const store = new SessionStore().getOrCreate("long-backoff");
    store.routing_enabled = true;
    const pending = basePending(true);
    applyProviderFailureToRecord({policy, store, session_id: "long-backoff", pending,
      httpStatus: 429, stopReason: "error", error: {headers: {"retry-after": 1200}}});
    expect(store.unavailable_models.has(pending.authorized.model)).toBe(true);
    expect(store.provider_backoff_until_ms.size).toBe(0);
  });
});
