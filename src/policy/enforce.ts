import { parseRef, sameProvider, tierOfModel } from "../economics/model-ref.js";
import type { CostEstimate, Effort, EngineRecommendation, ModelRef, SessionSignals } from "../types.js";
import { contextExceedsProviderLimit } from "./provider-limits.js";
import type { Policy } from "./schema.js";

export interface EnforceInput {
  policy: Policy;
  recommendation: EngineRecommendation;
  signals: SessionSignals;
  previous_model: ModelRef | null;
  previous_tier: number | null;
  cost: CostEstimate;
  routing_enabled: boolean;
  unavailable_models?: Set<ModelRef>;
  /** Cumulative estimated commercial spend for this task so far (USD). */
  spend_so_far_usd?: number;
}

export interface EnforceResult {
  model: ModelRef;
  effort: Effort;
  tier: number;
  rules_applied: string[];
  switched: boolean;
  explanation: string;
  /** When true, no authorized model may be executed. */
  blocked: boolean;
  block_reason: string | null;
  floor: number;
}

function tierOf(policy: Policy, model: ModelRef): number {
  return tierOfModel(policy.tiers, model);
}

export function modelForTier(policy: Policy, tier: number): ModelRef {
  const exact = policy.tiers[String(tier)];
  if (exact) return exact;
  const tiers = Object.keys(policy.tiers)
    .map(Number)
    .sort((a, b) => a - b);
  for (const t of tiers) {
    if (t >= tier) return policy.tiers[String(t)]!;
  }
  const max = Math.max(...tiers);
  return policy.tiers[String(max)]!;
}

/** Floor from trusted path metadata and tool-observed paths only. */
export function computeFloor(policy: Policy, signals: SessionSignals): { floor: number; reasons: string[] } {
  let floor = 1;
  const reasons: string[] = [];

  for (const taskPath of signals.task_paths) {
    const f = policy.task_path_floors[taskPath];
    if (typeof f === "number" && f > floor) {
      floor = f;
      reasons.push(`task_path_floor:${taskPath}=${f}`);
    }
  }

  const seen = [...signals.sensitive_paths_seen];
  for (const rule of policy.sensitive_path_floors) {
    for (const p of rule.paths) {
      if (seen.some((s) => s.includes(p) || s.startsWith(p))) {
        if (rule.min_tier > floor) {
          floor = rule.min_tier;
          reasons.push(`sensitive_path_floor:${p}=${rule.min_tier}`);
        }
      }
    }
  }

  return { floor, reasons };
}

/**
 * Policy makes the final authorized decision. Engine advice cannot push below a floor.
 * Untrusted text must never lower the tier.
 */
export function enforcePolicy(input: EnforceInput): EnforceResult {
  const { policy, recommendation, signals, previous_model, cost, routing_enabled } = input;
  const rules_applied: string[] = [];
  let blocked = false;
  let block_reason: string | null = null;

  if (!routing_enabled) {
    rules_applied.push("routing_disabled");
    const model = policy.pinned_when_disabled;
    return {
      model,
      effort: policy.pinned_effort_when_disabled,
      tier: tierOf(policy, model),
      rules_applied,
      switched: previous_model !== null && previous_model !== model,
      explanation: "Routing disabled; pinned model from policy.",
      blocked: false,
      block_reason: null,
      floor: tierOf(policy, model),
    };
  }

  const { floor, reasons: floorReasons } = computeFloor(policy, signals);
  rules_applied.push(...floorReasons);
  if (floorReasons.length === 0) rules_applied.push("floor:default=1");

  let desiredTier = Math.max(recommendation.suggested_tier, floor);
  rules_applied.push(`engine_suggested_tier=${recommendation.suggested_tier}`);

  const spend = input.spend_so_far_usd ?? 0;
  const overBudget = spend >= policy.cost_ceiling_usd;
  const prevTierEarly =
    input.previous_tier ?? (previous_model ? tierOf(policy, previous_model) : null);
  if (overBudget) {
    rules_applied.push(
      `budget_ceiling_reached:spend=${spend.toFixed(6)}>=${policy.cost_ceiling_usd}`,
    );
    if (policy.budget_vs_safety === "prefer_budget") {
      // Cheapest authorized path that still meets the floor.
      desiredTier = floor;
      rules_applied.push("budget_enforced:prefer_budget_clamp_to_floor");
    } else {
      // prefer_safety: never drop below floor; suppress optional escalations when over budget.
      desiredTier = floor;
      if (prevTierEarly != null && prevTierEarly >= floor) {
        // Stay put rather than thrashing; overspend is allowed to keep safety/stability.
        desiredTier = prevTierEarly;
      }
      rules_applied.push("budget_enforced:prefer_safety_hold_or_floor");
    }
  } else if (policy.budget_vs_safety === "prefer_safety") {
    rules_applied.push("budget_vs_safety:prefer_safety");
  }

  // Untrusted text may raise but never lower.
  if (policy.untrusted_text_may_raise && !overBudget) {
    const text = signals.latest_user_text.toLowerCase();
    if (/\b(production|security|auth|payment|pci)\b/.test(text) && desiredTier < 3) {
      if (recommendation.suggested_tier >= 2) {
        desiredTier = Math.max(desiredTier, recommendation.suggested_tier);
        rules_applied.push("untrusted_text_nudge_raise");
      }
    }
  }
  if (policy.untrusted_text_may_lower) {
    throw new Error("policy violation: untrusted_text_may_lower must be false");
  }

  // Hysteresis / dwell
  let model = modelForTier(policy, desiredTier);
  const effort = recommendation.effort;
  const prevTier = input.previous_tier ?? (previous_model ? tierOf(policy, previous_model) : null);
  const escalating = prevTier != null && desiredTier > prevTier;
  const escalationSignals = recommendation.supporting_signals.some((s) =>
    ["failed_command", "failing_tests", "stalled_turns", "repeated_edits"].includes(s),
  );
  const floorForcesUp = floor > (prevTier ?? 0);

  if (
    previous_model &&
    previous_model !== model &&
    signals.calls_since_switch < policy.min_dwell_calls
  ) {
    if (floorForcesUp) {
      rules_applied.push("dwell_overridden_by_floor");
    } else if (escalating && escalationSignals && !overBudget) {
      rules_applied.push("dwell_overridden_by_escalation");
    } else if (prevTier != null) {
      model = previous_model;
      rules_applied.push(
        `no_switch:within_dwell_window(${signals.calls_since_switch}<${policy.min_dwell_calls})`,
      );
    }
  }

  // Warm cache economics: skip optional down/side switches that cost more,
  // unless budget enforcement already demanded a step-down.
  if (
    !(overBudget && policy.budget_vs_safety === "prefer_budget") &&
    previous_model &&
    previous_model !== model &&
    cost.premium_usd != null &&
    cost.premium_usd > 0 &&
    cost.cache_warm &&
    desiredTier <= (prevTier ?? desiredTier) &&
    floor <= (prevTier ?? floor)
  ) {
    if (policy.no_switch.includes("warm_cache_and_switch_costs_more")) {
      model = previous_model;
      rules_applied.push("no_switch:warm_cache_and_switch_costs_more");
    }
  }

  // Low confidence: stay (unless floor forces)
  if (
    previous_model &&
    previous_model !== model &&
    recommendation.confidence < policy.step_up.min_confidence_to_step_up &&
    desiredTier > (prevTier ?? 0) &&
    floor <= (prevTier ?? floor)
  ) {
    if (policy.no_switch.includes("below_min_confidence")) {
      model = previous_model;
      rules_applied.push("no_switch:below_min_confidence");
    }
  }

  // Provider token-limit awareness: treat oversize context like unavailability
  // when routing is on. Pin modes (A/B) keep the pinned model and log the risk.
  const contextTokens = signals.context_tokens;
  const overLimit = (m: ModelRef): boolean =>
    contextExceedsProviderLimit(policy, m, contextTokens);

  if (overLimit(model)) {
    rules_applied.push(
      `provider_context_limit_exceeded:${model}:tokens=${contextTokens}`,
    );
  }

  // Availability / fail-closed (+ context-limit exclusion when routing)
  const unavailable = input.unavailable_models ?? new Set();
  const excluded = (m: ModelRef): boolean => unavailable.has(m) || overLimit(m);

  if (excluded(model)) {
    if (unavailable.has(model)) {
      rules_applied.push(`provider_unavailable:${model}`);
    }
    if (policy.provider_unavailable === "fallback_if_floor_met") {
      const alt = policy.allowed_models.find(
        (m) => !excluded(m) && tierOf(policy, m) >= floor,
      );
      if (alt) {
        model = alt;
        rules_applied.push(`fallback_to:${alt}`);
        rules_applied.push("escalated_for_context_or_provider_error");
      } else {
        blocked = true;
        block_reason = `no_authorized_model_available:floor=${floor};unavailable=${[...unavailable].join(",")};context_tokens=${contextTokens}`;
        rules_applied.push("fail_closed_no_fallback");
      }
    } else {
      const alt = policy.allowed_models.find(
        (m) => !excluded(m) && tierOf(policy, m) >= floor,
      );
      if (alt) {
        model = alt;
        rules_applied.push(`fail_closed_fallback_floor_met:${alt}`);
      } else {
        blocked = true;
        block_reason = `fail_closed:no_authorized_model_available:floor=${floor}`;
        rules_applied.push("fail_closed");
      }
    }
  }

  // Final floor clamp — never below (unless blocked).
  if (!blocked) {
    const finalTier = Math.max(tierOf(policy, model), floor);
    if (finalTier !== tierOf(policy, model)) {
      model = modelForTier(policy, finalTier);
      rules_applied.push(`floor_clamp_to_${finalTier}`);
    }
    if (tierOf(policy, model) < floor) {
      blocked = true;
      block_reason = `model_below_floor:${model}:tier=${tierOf(policy, model)}:floor=${floor}`;
      rules_applied.push("fail_closed_below_floor");
    }
  }

  if (!blocked && !policy.allowed_models.includes(model)) {
    throw new Error(`policy produced disallowed model ${model}`);
  }

  return {
    model,
    effort,
    tier: blocked ? floor : tierOf(policy, model),
    rules_applied,
    switched: !blocked && previous_model !== null && previous_model !== model,
    explanation: blocked
      ? `Blocked: ${block_reason}`
      : `Authorized ${model} (tier ${tierOf(policy, model)}); floor=${floor}; engine suggested ${recommendation.model}.`,
    blocked,
    block_reason,
    floor,
  };
}

/**
 * Cross-provider switches execute immediately (per-call routing).
 * Thought-signature gaps for Gemini are repaired in before_provider_request
 * via src/compatibility/gemini.ts — do not blanket-defer here.
 * Floors / budget / hysteresis remain in enforcePolicy().
 */
export function applyContinuationDeferral(args: {
  reason: string;
  previous_model: ModelRef | null;
  authorized: EnforceResult;
  policy: Policy;
}): {
  result: EnforceResult;
  deferred_target: ModelRef | null;
  errors: string[];
} {
  void args.reason;
  void args.previous_model;
  void args.policy;
  const errors: string[] = [];
  if (
    args.previous_model &&
    args.authorized.model !== args.previous_model &&
    !sameProvider(args.previous_model, args.authorized.model) &&
    !args.authorized.blocked
  ) {
    errors.push(
      `cross_provider_switch:${args.previous_model}->${args.authorized.model}`,
    );
  }
  return { result: args.authorized, deferred_target: null, errors };
}

export function readFloorField(
  policyDoc: Record<string, unknown>,
  fieldName: string,
): number {
  if (!(fieldName in policyDoc)) {
    throw new Error(`policy field missing: ${fieldName} (refusing default 0)`);
  }
  const v = policyDoc[fieldName];
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new Error(`policy field ${fieldName} is not a number`);
  }
  return v;
}

export { parseRef, sameProvider };
