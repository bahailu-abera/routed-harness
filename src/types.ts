/** Shared types for the Copperline router. */

export type Effort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export type ModelRef = string; // "provider/model_id"

export interface SessionSignals {
  failed_commands: number;
  failing_tests: number;
  repeated_edits: number;
  stalled_turns: number;
  successful_verifications: number;
  clean_turns: number;
  task_complexity: number; // 0..1 heuristic
  context_tokens: number | null;
  sensitive_paths_seen: string[];
  task_paths: string[]; // e.g. review, plan, edit
  turn_index: number;
  calls_since_switch: number;
  last_tool_names: string[];
  /** Untrusted free text from the latest user message (never used to lower floors). */
  latest_user_text: string;
}

export interface EngineRecommendation {
  model: ModelRef;
  effort: Effort;
  confidence: number; // 0..1
  reasoning: string;
  supporting_signals: string[];
  suggested_tier: number;
}

export interface CostEstimate {
  stay_usd: number | null;
  switch_usd: number | null;
  premium_usd: number | null;
  prefix_tokens: number | null;
  cache_warm: boolean;
  cache_age_ms: number | null;
  stay_assumes_cache_read: boolean;
  switch_assumes_cache_write: boolean;
  notes: string[];
}

export interface NormalizedUsage {
  uncached_input: number | null;
  cached_input: number | null;
  /** Cache-write / creation tokens when reported (Pi cacheWrite). Null if absent. */
  cache_write: number | null;
  output: number | null;
  /** Reasoning subset when reported. Pi: subset of output — do not double-bill. */
  reasoning: number | null;
  raw: Record<string, unknown>;
  unknown_fields: string[];
  /** Detected usage dialect: pi (input already uncached) vs openai_total. */
  dialect?: "pi" | "openai_total" | "unknown";
}

export interface AuthorizedDecision {
  model: ModelRef;
  effort: Effort;
  tier: number;
  rules_applied: string[];
  engine: EngineRecommendation;
  cost: CostEstimate;
  switched: boolean;
  routing_enabled: boolean;
  explanation: string;
}

export interface DecisionRecord {
  schema_version: "1.0.0";
  task_id: string;
  session_id: string;
  decision_id: string;
  parent_id: string | null;
  turn_index: number;
  ts: string;
  engine_name: string;
  engine_version: string;
  policy_version: string;
  signals: SessionSignals;
  recommendation: EngineRecommendation;
  previous_model: ModelRef | null;
  authorized: AuthorizedDecision;
  actual_provider: string | null;
  actual_model: string | null;
  actual_usage: NormalizedUsage | null;
  estimated_cost_usd: number | null;
  latency_ms: number | null;
  errors: string[];
  outcome: string | null;
  compatibility?: {
    compatibility_repair_applied: boolean;
    physical_provider: string | null;
    physical_model: string | null;
    repaired_function_call_count: number;
    original_signature_preserved: number;
    response_status: number | null;
    notes: string[];
  } | null;
}
