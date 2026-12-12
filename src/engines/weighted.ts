import type { Policy } from "../policy/schema.js";
import type { Effort, EngineRecommendation, SessionSignals } from "../types.js";
import { RulesEngine } from "./rules.js";
import type { DecisionEngine } from "./types.js";

/** Configurable weights; policy still decides floors afterwards. */
export const DEFAULT_WEIGHTS = {
  failed_commands: 0.25,
  failing_tests: 0.25,
  repeated_edits: 0.15,
  stalled_turns: 0.15,
  task_complexity: 0.2,
  successful_verification: -0.2,
  large_context: 0.05,
};

export class WeightedEngine implements DecisionEngine {
  readonly name = "weighted";
  readonly version = "1.0.0";

  constructor(private readonly weights = DEFAULT_WEIGHTS) {}

  recommend(signals: SessionSignals, policy: Policy): EngineRecommendation {
    const w = this.weights;
    let score = 0;
    const supporting: string[] = [];

    if (signals.failed_commands > 0) {
      score += w.failed_commands * Math.min(1, signals.failed_commands);
      supporting.push("failed_commands");
    }
    if (signals.failing_tests > 0) {
      // A single failing-test signal should clear the strong-tier threshold.
      score += Math.max(w.failing_tests, 0.5) * Math.min(1, signals.failing_tests);
      supporting.push("failing_tests");
    }
    if (signals.repeated_edits > 0) {
      score += w.repeated_edits * Math.min(1, signals.repeated_edits / 3);
      supporting.push("repeated_edits");
    }
    if (signals.stalled_turns > 0) {
      score += w.stalled_turns * Math.min(1, signals.stalled_turns / 2);
      supporting.push("stalled_turns");
    }
    score += w.task_complexity * signals.task_complexity;
    if (signals.task_complexity >= 0.6) supporting.push("task_complexity");

    if (signals.successful_verifications > 0 && signals.clean_turns >= 2) {
      score += w.successful_verification;
      supporting.push("successful_verification");
    }

    if ((signals.context_tokens ?? 0) > 80_000) {
      score += w.large_context;
      supporting.push("large_context");
    }

    score = Math.max(0, Math.min(1, score));
    const tier = score >= 0.45 ? 3 : 1;
    const effort: Effort = score >= 0.7 ? "high" : score >= 0.45 ? "medium" : "low";
    const model = policy.tiers[String(tier)] ?? policy.allowed_models[0]!;

    return {
      model,
      effort,
      confidence: 0.4 + score * 0.5,
      reasoning: `Weighted score ${score.toFixed(2)} → tier ${tier}`,
      supporting_signals: supporting.length ? supporting : ["low_score_economy"],
      suggested_tier: tier,
    };
  }
}

export function createEngine(name: "rules" | "weighted"): DecisionEngine {
  return name === "weighted" ? new WeightedEngine() : new RulesEngine();
}
