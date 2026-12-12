import { z } from "zod";

/**
 * Safety-critical fields are required. Missing them must throw — never default to the cheapest tier.
 */
export const PolicySchema = z
  .object({
    version: z.string().min(1),
    engine: z.enum(["rules", "weighted"]),
    allowed_models: z.array(z.string().min(1)).min(1),
    tiers: z.record(z.string(), z.string().min(1)),
    pinned_when_disabled: z.string().min(1),
    pinned_effort_when_disabled: z.enum([
      "off",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
    ]),
    cost_ceiling_usd: z.number().positive(),
    latency_target_ms: z.number().int().positive(),
    sensitive_path_floors: z
      .array(
        z.object({
          paths: z.array(z.string().min(1)).min(1),
          min_tier: z.number().int().min(1).max(3),
        }),
      )
      .min(1),
    task_path_floors: z.record(z.string(), z.number().int().min(1).max(3)),
    step_up: z.object({
      after_failed_command: z.boolean(),
      after_failing_tests: z.boolean(),
      after_repeated_edits: z.boolean(),
      after_stalled_turns: z.number().int().min(1),
      min_confidence_to_step_up: z.number().min(0).max(1),
    }),
    step_down: z.object({
      after_successful_verification: z.boolean(),
      require_consecutive_clean_turns: z.number().int().min(1),
      never_below_floor: z.boolean(),
    }),
    no_switch: z.array(z.string()).min(1),
    min_dwell_calls: z.number().int().min(1),
    budget_vs_safety: z.enum(["prefer_safety", "prefer_budget"]),
    provider_unavailable: z.enum(["fallback_if_floor_met", "fail_closed"]),
    /** Per-model request/context token ceilings used for preemptive escalation. */
    provider_limits: z
      .record(
        z.string(),
        z.object({
          max_context_tokens: z.number().int().positive(),
        }),
      )
      .default({}),
    /**
     * How routing reacts to provider HTTP failures (413 payload/TPM, 429 rate limit).
     * A/B with routing disabled never auto-switches — failures are logged only.
     */
    provider_error_handling: z
      .object({
        escalate_http_statuses: z.array(z.number().int()).min(1),
        max_retries_per_model: z.number().int().min(0).max(10),
        /** Soft 429 exponential backoff base (ms); Retry-After overrides when present. */
        base_backoff_ms: z.number().int().positive().default(1000),
        max_backoff_ms: z.number().int().positive().default(30_000),
      })
      .default({
        escalate_http_statuses: [413, 429],
        max_retries_per_model: 2,
        base_backoff_ms: 1000,
        max_backoff_ms: 30_000,
      }),
    untrusted_text_may_raise: z.boolean(),
    untrusted_text_may_lower: z.literal(false),
    detection_limits: z.string().min(1),
  })
  .superRefine((p, ctx) => {
    if (p.untrusted_text_may_lower !== false) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "untrusted_text_may_lower must be false",
        path: ["untrusted_text_may_lower"],
      });
    }

    const tierNums = Object.keys(p.tiers).map(Number);
    if (tierNums.some((n) => !Number.isInteger(n) || n < 1)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "tier keys must be positive integers",
        path: ["tiers"],
      });
    }

    for (const [tier, model] of Object.entries(p.tiers)) {
      if (!p.allowed_models.includes(model)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `tier ${tier} model ${model} not in allowed_models`,
          path: ["tiers", tier],
        });
      }
    }

    if (!p.allowed_models.includes(p.pinned_when_disabled)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "pinned_when_disabled must be in allowed_models",
        path: ["pinned_when_disabled"],
      });
    }

    const maxTier = Math.max(...tierNums, 0);
    const maxTierModel = p.tiers[String(maxTier)];
    if (!maxTierModel || !p.allowed_models.includes(maxTierModel)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "highest tier model must exist and be allowed",
        path: ["tiers"],
      });
    }

    // Every sensitive / task floor must be satisfiable by some configured tier.
    const satisfiable = (need: number): boolean =>
      tierNums.some((t) => t >= need && !!p.tiers[String(t)]);

    for (const [i, rule] of p.sensitive_path_floors.entries()) {
      if (!satisfiable(rule.min_tier)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `sensitive_path_floors[${i}].min_tier=${rule.min_tier} is not satisfiable by any configured tier`,
          path: ["sensitive_path_floors", i, "min_tier"],
        });
      }
    }
    for (const [name, need] of Object.entries(p.task_path_floors)) {
      if (!satisfiable(need)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `task_path_floors.${name}=${need} is not satisfiable by any configured tier`,
          path: ["task_path_floors", name],
        });
      }
    }
  });

export type Policy = z.infer<typeof PolicySchema>;
