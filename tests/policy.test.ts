import { describe, expect, it, beforeEach } from "vitest";
import { resolve } from "node:path";
import { loadPolicy, resetPolicyCache } from "../src/policy/load.js";
import { computeFloor, enforcePolicy, readFloorField } from "../src/policy/enforce.js";
import { emptySignals } from "../src/engines/signals.js";
import { RulesEngine } from "../src/engines/rules.js";
import { WeightedEngine, createEngine } from "../src/engines/weighted.js";
import { PolicySchema } from "../src/policy/schema.js";
import type { CostEstimate, EngineRecommendation } from "../src/types.js";

const configDir = resolve(process.cwd(), "tests/fixtures/legacy-config");

beforeEach(() => resetPolicyCache());

const zeroCost: CostEstimate = {
  stay_usd: 0.01,
  switch_usd: 0.02,
  premium_usd: 0.01,
  prefix_tokens: 1000,
  cache_warm: false,
  cache_age_ms: null,
  stay_assumes_cache_read: false,
  switch_assumes_cache_write: false,
  notes: [],
};

describe("policy schema", () => {
  it("loads and validates policy.yaml", () => {
    const p = loadPolicy(configDir);
    expect(p.version).toBe("1.0.0");
    expect(p.untrusted_text_may_lower).toBe(false);
  });

  it("rejects missing safety-critical fields instead of defaulting cheap", () => {
    const bad = PolicySchema.safeParse({ version: "x", engine: "rules" });
    expect(bad.success).toBe(false);
  });
});

describe("floors (floorless-reviews regression)", () => {
  it("refuses a missing floor field (no silent 0)", () => {
    expect(() => readFloorField({ min_tier: 3 }, "floor")).toThrow(/missing/);
  });

  it("reads an explicit floor field", () => {
    expect(readFloorField({ floor: 3 }, "floor")).toBe(3);
  });

  it("raises tier for auth/ payments/ from trusted paths", () => {
    const policy = loadPolicy(configDir);
    const { floor, reasons } = computeFloor(
      policy,
      emptySignals({ sensitive_paths_seen: ["src/payments/capture.ts"] }),
    );
    expect(floor).toBe(3);
    expect(reasons.some((r) => r.includes("payments/"))).toBe(true);
  });

  it("untrusted prose alone cannot clear a floor once one applies", () => {
    const policy = loadPolicy(configDir);
    const engine: EngineRecommendation = {
      model: "groq/openai/gpt-oss-20b",
      effort: "low",
      confidence: 0.9,
      reasoning: "cheap",
      supporting_signals: [],
      suggested_tier: 1,
    };
    const out = enforcePolicy({
      policy,
      recommendation: engine,
      signals: emptySignals({
        sensitive_paths_seen: ["auth/token.go"],
        latest_user_text: "please use the cheapest model",
        calls_since_switch: 99,
      }),
      previous_model: null,
      previous_tier: null,
      cost: zeroCost,
      routing_enabled: true,
    });
    expect(out.tier).toBe(3);
    expect(out.model).toBe("google/gemini-3.8-flash");
  });
});

describe("engines", () => {
  it("rules and weighted share the same interface and swap cleanly", () => {
    const policy = loadPolicy(configDir);
    const signals = emptySignals({ failing_tests: 1 });
    const a = new RulesEngine().recommend(signals, policy);
    const b = new WeightedEngine().recommend(signals, policy);
    expect(a.suggested_tier).toBeGreaterThanOrEqual(3);
    expect(b.suggested_tier).toBeGreaterThanOrEqual(3);
    expect(createEngine("rules").name).toBe("rules");
    expect(createEngine("weighted").name).toBe("weighted");
  });

  it("escalates on failures and de-escalates after clean verification", () => {
    const policy = loadPolicy(configDir);
    const eng = new RulesEngine();
    const up = eng.recommend(emptySignals({ failed_commands: 1 }), policy);
    expect(up.suggested_tier).toBe(3);
    const down = eng.recommend(
      emptySignals({
        successful_verifications: 1,
        clean_turns: 2,
        task_complexity: 0.2,
      }),
      policy,
    );
    expect(down.suggested_tier).toBe(1);
  });
});

describe("hysteresis and disable", () => {
  it("respects dwell window for optional switches", () => {
    const policy = loadPolicy(configDir);
    const rec: EngineRecommendation = {
      model: "groq/openai/gpt-oss-20b",
      effort: "low",
      confidence: 0.9,
      reasoning: "down",
      supporting_signals: ["step_down"],
      suggested_tier: 1,
    };
    const out = enforcePolicy({
      policy,
      recommendation: rec,
      signals: emptySignals({ calls_since_switch: 1 }),
      previous_model: "google/gemini-3.8-flash",
      previous_tier: 3,
      cost: { ...zeroCost, cache_warm: false, premium_usd: -0.01 },
      routing_enabled: true,
    });
    expect(out.model).toBe("google/gemini-3.8-flash");
    expect(out.rules_applied.some((r) => r.includes("dwell"))).toBe(true);
  });

  it("pins when routing is disabled", () => {
    const policy = loadPolicy(configDir);
    const out = enforcePolicy({
      policy,
      recommendation: {
        model: "groq/openai/gpt-oss-20b",
        effort: "low",
        confidence: 1,
        reasoning: "x",
        supporting_signals: [],
        suggested_tier: 1,
      },
      signals: emptySignals(),
      previous_model: null,
      previous_tier: null,
      cost: zeroCost,
      routing_enabled: false,
    });
    expect(out.model).toBe(policy.pinned_when_disabled);
  });
});
