import type { EngineRecommendation, SessionSignals } from "../types.js";
import type { Policy } from "../policy/schema.js";

export interface DecisionEngine {
  readonly name: string;
  readonly version: string;
  recommend(signals: SessionSignals, policy: Policy): EngineRecommendation;
}
