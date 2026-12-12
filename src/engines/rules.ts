import type { Policy } from "../policy/schema.js";
import type { Effort, EngineRecommendation, SessionSignals } from "../types.js";
import type { DecisionEngine } from "./types.js";

function tierModel(policy: Policy, tier: number): string {
  return policy.tiers[String(tier)] ?? policy.tiers["3"] ?? policy.allowed_models[0]!;
}

export class RulesEngine implements DecisionEngine {
  readonly name = "rules";
  readonly version = "1.0.0";

  recommend(signals: SessionSignals, policy: Policy): EngineRecommendation {
    const supporting: string[] = [];
    let tier = 1;
    let effort: Effort = "low";
    let confidence = 0.6;

    if (signals.task_complexity >= 0.7) {
      tier = 3;
      effort = "medium";
      supporting.push("high_task_complexity");
      confidence = 0.7;
    }

    if (policy.step_up.after_failed_command && signals.failed_commands > 0) {
      tier = Math.max(tier, 3);
      effort = "high";
      supporting.push("failed_command");
      confidence = Math.max(confidence, 0.75);
    }

    if (policy.step_up.after_failing_tests && signals.failing_tests > 0) {
      tier = Math.max(tier, 3);
      effort = "high";
      supporting.push("failing_tests");
      confidence = Math.max(confidence, 0.8);
    }

    if (policy.step_up.after_repeated_edits && signals.repeated_edits >= 3) {
      tier = Math.max(tier, 3);
      supporting.push("repeated_edits");
      confidence = Math.max(confidence, 0.7);
    }

    if (signals.stalled_turns >= policy.step_up.after_stalled_turns) {
      tier = Math.max(tier, 3);
      effort = "high";
      supporting.push("stalled_turns");
      confidence = Math.max(confidence, 0.75);
    }

    // De-escalate when clean
    if (
      policy.step_down.after_successful_verification &&
      signals.successful_verifications > 0 &&
      signals.clean_turns >= policy.step_down.require_consecutive_clean_turns &&
      signals.failed_commands === 0 &&
      signals.failing_tests === 0
    ) {
      if (tier > 1) {
        tier = 1;
        effort = "low";
        supporting.push("step_down_after_clean_verification");
        confidence = 0.55;
      }
    }

    if (signals.sensitive_paths_seen.length > 0 || signals.task_paths.includes("review")) {
      supporting.push("sensitive_or_review_context");
    }

    if (supporting.length === 0) {
      supporting.push("routine_default_economy");
      confidence = 0.5;
    }

    const model = tierModel(policy, tier);
    return {
      model,
      effort,
      confidence,
      reasoning: `Rules engine chose tier ${tier} from: ${supporting.join(", ")}`,
      supporting_signals: supporting,
      suggested_tier: tier,
    };
  }
}
