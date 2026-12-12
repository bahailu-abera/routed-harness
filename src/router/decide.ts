import { randomUUID } from "node:crypto";
import { CacheTracker } from "../economics/cache.js";
import { estimateStayVsSwitch } from "../economics/estimate.js";
import type { DecisionEngine } from "../engines/types.js";
import { applyContinuationDeferral, enforcePolicy } from "../policy/enforce.js";
import type { Policy } from "../policy/schema.js";
import type {
  AuthorizedDecision,
  DecisionRecord,
  ModelRef,
  SessionSignals,
} from "../types.js";

export class RoutingBlockedError extends Error {
  constructor(
    message: string,
    readonly block_reason: string,
  ) {
    super(message);
    this.name = "RoutingBlockedError";
  }
}

export interface DecideArgs {
  policy: Policy;
  engine: DecisionEngine;
  signals: SessionSignals;
  session_id: string;
  task_id: string;
  parent_id?: string | null;
  previous_model: ModelRef | null;
  previous_tier: number | null;
  routing_enabled: boolean;
  tracker: CacheTracker;
  unavailable_models?: Set<ModelRef>;
  spend_so_far_usd?: number;
  /** Route reason from Pi virtual model: user | continuation | retry | direct */
  route_reason?: string;
}

export function decide(args: DecideArgs): {
  authorized: AuthorizedDecision;
  record: DecisionRecord;
  deferred_target: ModelRef | null;
} {
  const recommendation = args.engine.recommend(args.signals, args.policy);

  const candidate = recommendation.model;
  const current = args.previous_model ?? candidate;
  const cost = estimateStayVsSwitch({
    session_id: args.session_id,
    current,
    candidate,
    prefix_tokens: args.signals.context_tokens,
    tracker: args.tracker,
  });

  let enforced = enforcePolicy({
    policy: args.policy,
    recommendation,
    signals: args.signals,
    previous_model: args.previous_model,
    previous_tier: args.previous_tier,
    cost,
    routing_enabled: args.routing_enabled,
    unavailable_models: args.unavailable_models,
    spend_so_far_usd: args.spend_so_far_usd,
  });

  const defer = applyContinuationDeferral({
    reason: args.route_reason ?? "user",
    previous_model: args.previous_model,
    authorized: enforced,
    policy: args.policy,
  });
  enforced = defer.result;

  // Re-estimate economics for the *executed* authorized model.
  const finalCost =
    args.previous_model && args.previous_model !== enforced.model
      ? estimateStayVsSwitch({
          session_id: args.session_id,
          current: args.previous_model,
          candidate: enforced.model,
          prefix_tokens: args.signals.context_tokens,
          tracker: args.tracker,
        })
      : args.previous_model === enforced.model
        ? estimateStayVsSwitch({
            session_id: args.session_id,
            current: enforced.model,
            candidate: enforced.model,
            prefix_tokens: args.signals.context_tokens,
            tracker: args.tracker,
          })
        : cost;

  const authorized: AuthorizedDecision = {
    model: enforced.model,
    effort: enforced.effort,
    tier: enforced.tier,
    rules_applied: enforced.rules_applied,
    engine: recommendation,
    cost: finalCost,
    switched: enforced.switched,
    routing_enabled: args.routing_enabled,
    explanation: enforced.explanation,
  };

  const record: DecisionRecord = {
    schema_version: "1.0.0",
    task_id: args.task_id,
    session_id: args.session_id,
    decision_id: randomUUID(),
    parent_id: args.parent_id ?? null,
    turn_index: args.signals.turn_index,
    ts: new Date().toISOString(),
    engine_name: args.engine.name,
    engine_version: args.engine.version,
    policy_version: args.policy.version,
    signals: { ...args.signals },
    recommendation,
    previous_model: args.previous_model,
    authorized,
    actual_provider: null,
    actual_model: null,
    actual_usage: null,
    estimated_cost_usd: null,
    latency_ms: null,
    errors: [...defer.errors],
    outcome: enforced.blocked ? "blocked" : null,
  };

  if (enforced.blocked) {
    record.errors.push(enforced.block_reason ?? "blocked");
    throw new RoutingBlockedError(
      `Copperline routing blocked: ${enforced.block_reason}`,
      enforced.block_reason ?? "blocked",
    );
  }

  return { authorized, record, deferred_target: defer.deferred_target };
}
