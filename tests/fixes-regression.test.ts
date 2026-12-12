import { describe, expect, it, beforeEach } from "vitest";
import { resolve } from "node:path";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CacheTracker } from "../src/economics/cache.js";
import { pricingRefFromActual } from "../src/economics/model-ref.js";
import { emptySignals } from "../src/engines/signals.js";
import { createEngine } from "../src/engines/weighted.js";
import {
  aggregateChildTraces,
  assertCanSpawnSubagent,
  trustedSubagentDepth,
} from "../src/extension/subagent.js";
import { buildReceipt } from "../src/observability/receipt.js";
import {
  applyContinuationDeferral,
  enforcePolicy,
} from "../src/policy/enforce.js";
import { loadPolicy, resetPolicyCache } from "../src/policy/load.js";
import { PolicySchema } from "../src/policy/schema.js";
import { decide, RoutingBlockedError } from "../src/router/decide.js";
import type { CostEstimate, EngineRecommendation } from "../src/types.js";
import { estimateStayVsSwitch } from "../src/economics/estimate.js";
import { resetPricingCache, loadPricing } from "../src/economics/pricing.js";
import { isForceSequenceAllowed } from "../src/extension/force-sequence.js";

const configDir = resolve(process.cwd(), "tests/fixtures/legacy-config");

beforeEach(() => {
  resetPolicyCache();
  resetPricingCache();
  loadPricing(configDir);
});

const cost: CostEstimate = {
  stay_usd: 0.01,
  switch_usd: 0.05,
  premium_usd: 0.04,
  prefix_tokens: 5000,
  cache_warm: true,
  cache_age_ms: 1000,
  stay_assumes_cache_read: true,
  switch_assumes_cache_write: false,
  notes: [],
};

const strongRec: EngineRecommendation = {
  model: "google/gemini-3.8-flash",
  effort: "high",
  confidence: 0.9,
  reasoning: "escalate",
  supporting_signals: ["failed_command"],
  suggested_tier: 3,
};

describe("cross-provider continuation (no blanket deferral)", () => {
  it("executes floor-forced cross-provider switch on continuation", () => {
    const policy = loadPolicy(configDir);
    const enforced = enforcePolicy({
      policy,
      recommendation: strongRec,
      signals: emptySignals({
        sensitive_paths_seen: ["payments/x.ts"],
        calls_since_switch: 99,
      }),
      previous_model: "groq/openai/gpt-oss-20b",
      previous_tier: 1,
      cost,
      routing_enabled: true,
    });
    expect(enforced.tier).toBe(3);

    const { result, deferred_target, errors } = applyContinuationDeferral({
      reason: "continuation",
      previous_model: "groq/openai/gpt-oss-20b",
      authorized: enforced,
      policy,
    });
    expect(result.model).toBe("google/gemini-3.8-flash");
    expect(result.tier).toBe(3);
    expect(result.switched).toBe(true);
    expect(deferred_target).toBeNull();
    expect(errors.some((e) => e.includes("cross_provider_switch:"))).toBe(true);
  });

  it("executes optional cross-provider switch on continuation (passthrough)", () => {
    const policy = loadPolicy(configDir);
    const enforced = enforcePolicy({
      policy,
      recommendation: strongRec,
      signals: emptySignals({ calls_since_switch: 99 }),
      previous_model: "google/gemini-3.8-flash",
      previous_tier: 3,
      cost,
      routing_enabled: true,
    });
    const wantEconomy = {
      ...enforced,
      model: "groq/openai/gpt-oss-20b" as const,
      tier: 1,
      switched: true,
      floor: 1,
    };
    const { result, deferred_target, errors } = applyContinuationDeferral({
      reason: "continuation",
      previous_model: "google/gemini-3.8-flash",
      authorized: wantEconomy,
      policy,
    });
    expect(result.model).toBe("groq/openai/gpt-oss-20b");
    expect(result.tier).toBe(1);
    expect(result.switched).toBe(true);
    expect(deferred_target).toBeNull();
    expect(errors.some((e) => e.includes("cross_provider_switch:"))).toBe(true);
  });

  it("keeps authorized cost/tier/switch consistent after continuation switch", () => {
    const policy = loadPolicy(configDir);
    const { authorized, record } = decide({
      policy,
      engine: createEngine("rules"),
      signals: emptySignals({
        calls_since_switch: 99,
        failed_commands: 1,
        context_tokens: 2000,
      }),
      session_id: "def1",
      task_id: "t1",
      previous_model: "google/gemini-3.8-flash",
      previous_tier: 3,
      routing_enabled: true,
      tracker: new CacheTracker(),
      route_reason: "continuation",
    });
    expect(authorized.model).toBe(record.authorized.model);
    expect(authorized.tier).toBe(record.authorized.tier);
    expect(authorized.switched).toBe(record.authorized.switched);
    expect(authorized.cost).toEqual(record.authorized.cost);
  });
});

describe("budget enforcement", () => {
  it("clamps to floor when over ceiling with prefer_budget", () => {
    const policy = { ...loadPolicy(configDir), budget_vs_safety: "prefer_budget" as const };
    const out = enforcePolicy({
      policy,
      recommendation: strongRec,
      signals: emptySignals({ calls_since_switch: 99 }),
      previous_model: "google/gemini-3.8-flash",
      previous_tier: 3,
      cost,
      routing_enabled: true,
      spend_so_far_usd: policy.cost_ceiling_usd + 0.01,
    });
    expect(out.tier).toBe(1);
    expect(out.rules_applied.some((r) => r.includes("budget_enforced"))).toBe(true);
  });

  it("does not drop below floor when over ceiling with prefer_safety", () => {
    const policy = loadPolicy(configDir);
    const out = enforcePolicy({
      policy,
      recommendation: {
        model: "groq/openai/gpt-oss-20b",
        effort: "low",
        confidence: 0.9,
        reasoning: "cheap",
        supporting_signals: [],
        suggested_tier: 1,
      },
      signals: emptySignals({
        sensitive_paths_seen: ["auth/a.ts"],
        calls_since_switch: 99,
      }),
      previous_model: "google/gemini-3.8-flash",
      previous_tier: 3,
      cost,
      routing_enabled: true,
      spend_so_far_usd: policy.cost_ceiling_usd + 1,
    });
    expect(out.tier).toBe(3);
  });
});

describe("fail-closed", () => {
  it("throws RoutingBlockedError when no authorized model remains", () => {
    const policy = loadPolicy(configDir);
    expect(() =>
      decide({
        policy,
        engine: createEngine("rules"),
        signals: emptySignals({
          sensitive_paths_seen: ["payments/x.ts"],
          calls_since_switch: 99,
        }),
        session_id: "fc1",
        task_id: "t",
        previous_model: null,
        previous_tier: null,
        routing_enabled: true,
        tracker: new CacheTracker(),
        unavailable_models: new Set([
          "google/gemini-3.8-flash",
          "groq/openai/gpt-oss-20b",
        ]),
      }),
    ).toThrow(RoutingBlockedError);
  });
});

describe("policy floor satisfiability", () => {
  it("rejects unsatisfiable sensitive floors", () => {
    const base = loadPolicy(configDir);
    const bad = PolicySchema.safeParse({
      ...base,
      sensitive_path_floors: [{ paths: ["auth/"], min_tier: 9 }],
    });
    expect(bad.success).toBe(false);
  });
});

describe("trusted subagent recursion", () => {
  it("uses env depth, not model args", () => {
    expect(trustedSubagentDepth({})).toBe(0);
    expect(trustedSubagentDepth({ COPPERLINE_SUBAGENT_DEPTH: "1" })).toBe(1);
    expect(() =>
      assertCanSpawnSubagent({ COPPERLINE_SUBAGENT_DEPTH: "1" }),
    ).toThrow(/trusted recursion/);
  });

  it("aggregates child trace costs into rollup", () => {
    const dir = mkdtempSync(join(tmpdir(), "child-traces-"));
    const task = "child-1";
    writeFileSync(
      join(dir, `${task}.jsonl`),
      `${JSON.stringify({
        authorized: { model: "groq/openai/gpt-oss-20b" },
        actual_provider: "groq",
        actual_model: "openai/gpt-oss-20b",
        actual_usage: { input_tokens: 1000, output_tokens: 100, cached_tokens: 0 },
        estimated_cost_usd: 0.0002,
      })}\n`,
    );
    const rollup = aggregateChildTraces(dir, task, 1234);
    expect(rollup.decisions).toBe(1);
    expect(rollup.estimated_cost_usd).toBeCloseTo(0.0002);
    expect(rollup.latency_ms).toBe(1234);
  });
});

describe("receipt uses actual model pricing + child costs", () => {
  it("prices with actual provider/model and includes children", () => {
    const ref = pricingRefFromActual("groq", "openai/gpt-oss-20b", "google/gemini-3.8-flash");
    expect(ref).toBe("groq/openai/gpt-oss-20b");

    const receipt = buildReceipt(
      "t",
      [
        {
          schema_version: "1.0.0",
          task_id: "t",
          session_id: "s",
          decision_id: "d",
          parent_id: null,
          turn_index: 1,
          ts: new Date().toISOString(),
          engine_name: "rules",
          engine_version: "1.0.0",
          policy_version: "1.0.0",
          signals: emptySignals(),
          recommendation: strongRec,
          previous_model: null,
          authorized: {
            model: "google/gemini-3.8-flash",
            effort: "medium",
            tier: 3,
            rules_applied: [],
            engine: strongRec,
            cost,
            switched: false,
            routing_enabled: true,
            explanation: "x",
          },
          actual_provider: "groq",
          actual_model: "openai/gpt-oss-20b",
          actual_usage: {
            uncached_input: 1000,
            cached_input: 0,
            cache_write: 0,
            output: 50,
            reasoning: null,
            raw: {},
            unknown_fields: [],
          },
          estimated_cost_usd: null,
          latency_ms: 500,
          errors: [],
          outcome: null,
        },
      ],
      "google/gemini-3.8-flash",
      1000,
      [
        {
          task_id: "child",
          model: "groq/openai/gpt-oss-20b",
          latency_ms: 200,
          estimated_cost_usd: 0.001,
          usage: null,
          decisions: 1,
        },
      ],
    );
    expect(receipt.child_cost_usd).toBeCloseTo(0.001);
    expect(receipt.child_tasks).toBe(1);
    expect(receipt.total_estimated_usd).toBeGreaterThan(0.001);
  });
});

describe("signal reset for de-escalation", () => {
  it("clears failed_commands so rules engine can step down", () => {
    const policy = loadPolicy(configDir);
    const eng = createEngine("rules");
    const up = eng.recommend(emptySignals({ failed_commands: 2 }), policy);
    expect(up.suggested_tier).toBe(3);
    const down = eng.recommend(
      emptySignals({
        failed_commands: 0,
        failing_tests: 0,
        successful_verifications: 1,
        clean_turns: 2,
        stalled_turns: 0,
        task_complexity: 0.2,
      }),
      policy,
    );
    expect(down.suggested_tier).toBe(1);
  });
});

describe("direct route reason still applies floors", () => {
  it("authorizes strong when sensitive paths present even for direct", () => {
    const policy = loadPolicy(configDir);
    const { authorized } = decide({
      policy,
      engine: createEngine("rules"),
      signals: emptySignals({
        sensitive_paths_seen: ["auth/login.ts"],
        calls_since_switch: 99,
      }),
      session_id: "direct1",
      task_id: "t",
      previous_model: null,
      previous_tier: null,
      routing_enabled: true,
      tracker: new CacheTracker(),
      route_reason: "direct",
    });
    expect(authorized.tier).toBe(3);
    expect(authorized.model).toBe("google/gemini-3.8-flash");
  });
});

describe("force_sequence safety + switch economics", () => {
  it("disables force_sequence in held-out eval mode", () => {
    expect(isForceSequenceAllowed({ COPPERLINE_EVAL_MODE: "heldout" } as NodeJS.ProcessEnv)).toBe(
      false,
    );
    expect(
      isForceSequenceAllowed({ COPPERLINE_ALLOW_FORCE_SEQUENCE: "0" } as NodeJS.ProcessEnv),
    ).toBe(false);
    expect(isForceSequenceAllowed({} as NodeJS.ProcessEnv)).toBe(true);
  });

  it("stay-vs-switch for an executed cross-provider switch is not same-model", () => {
    const tracker = new CacheTracker();
    tracker.recordCall("s", "groq/openai/gpt-oss-20b", 2000);
    const est = estimateStayVsSwitch({
      session_id: "s",
      current: "groq/openai/gpt-oss-20b",
      candidate: "google/gemini-3.8-flash",
      prefix_tokens: 2000,
      tracker,
    });
    expect(est.notes.some((n) => n.includes("candidate is current model"))).toBe(false);
    expect(est.notes.some((n) => n.includes("no shared cache"))).toBe(true);
    expect(est.premium_usd).not.toBeNull();
    expect(est.switch_usd).not.toBe(est.stay_usd);
  });
});
