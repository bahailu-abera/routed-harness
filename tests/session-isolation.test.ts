import { describe, expect, it } from "vitest";
import { SessionStore } from "../src/context/session-state.js";
import { decide } from "../src/router/decide.js";
import { loadPolicy, resetPolicyCache } from "../src/policy/load.js";
import { createEngine } from "../src/engines/weighted.js";
import { CacheTracker } from "../src/economics/cache.js";
import { emptySignals } from "../src/engines/signals.js";
import { buildReceipt } from "../src/observability/receipt.js";
import { resolve } from "node:path";
import { DecisionLog } from "../src/observability/decision-log.js";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("session isolation (pooled-policy-leak regression)", () => {
  it("keeps separate signal objects per session", () => {
    const store = new SessionStore();
    const a = store.getOrCreate("team-payments");
    const b = store.getOrCreate("team-growth");
    a.signals.sensitive_paths_seen.push("payments/x.ts");
    expect(b.signals.sensitive_paths_seen).toEqual([]);
    expect(store.hasLeak("team-payments", "team-growth")).toBe(false);
  });

  it("routing decisions do not share dwell state across sessions", () => {
    resetPolicyCache();
    const policy = loadPolicy(resolve(process.cwd(), "tests/fixtures/legacy-config"));
    const engine = createEngine("rules");
    const tracker = new CacheTracker();

    const payments = decide({
      policy,
      engine,
      signals: emptySignals({
        sensitive_paths_seen: ["auth/login.ts"],
        calls_since_switch: 99,
      }),
      session_id: "s-pay",
      task_id: "t-pay",
      previous_model: null,
      previous_tier: null,
      routing_enabled: true,
      tracker,
    });
    expect(payments.authorized.tier).toBe(3);

    const growth = decide({
      policy,
      engine,
      signals: emptySignals({ calls_since_switch: 99, task_complexity: 0.2 }),
      session_id: "s-growth",
      task_id: "t-growth",
      previous_model: null,
      previous_tier: null,
      routing_enabled: true,
      tracker,
    });
    expect(growth.authorized.tier).toBe(1);
  });
});

describe("decision log and receipt", () => {
  it("writes JSONL and builds a receipt with pinned-A estimate label", () => {
    resetPolicyCache();
    const policy = loadPolicy(resolve(process.cwd(), "tests/fixtures/legacy-config"));
    const engine = createEngine("rules");
    const tracker = new CacheTracker();
    const { record, authorized } = decide({
      policy,
      engine,
      signals: emptySignals({ turn_index: 1 }),
      session_id: "s1",
      task_id: "task1",
      previous_model: null,
      previous_tier: null,
      routing_enabled: true,
      tracker,
    });
    record.actual_usage = {
      uncached_input: 1000,
      cached_input: 0,
      cache_write: 0,
      output: 100,
      reasoning: null,
      raw: {},
      unknown_fields: [],
    };
    record.actual_model = authorized.model;
    record.latency_ms = 1200;

    const dir = mkdtempSync(join(tmpdir(), "copperline-log-"));
    const log = new DecisionLog(join(dir, "task1.jsonl"));
    log.append(record);
    const line = readFileSync(join(dir, "task1.jsonl"), "utf8").trim();
    expect(JSON.parse(line).decision_id).toBe(record.decision_id);

    const receipt = buildReceipt("task1", [record], "google/gemini-3.8-flash", 5000);
    expect(receipt.pinned_A_label).toBe("estimate_not_observed");
    expect(receipt.decisions).toBe(1);
  });
});

describe("resumed receipt history", () => {
  it("loads all decisions once and excludes other sessions", () => {
    const dir = mkdtempSync(join(tmpdir(), "copperline-resume-"));
    const path = join(dir, "local.jsonl");
    const first = new DecisionLog(path);
    const policy = loadPolicy(resolve(process.cwd(), "tests/fixtures/legacy-config"));
    const make = (session_id: string, turn_index: number) => decide({
      policy, engine: createEngine("rules"), signals: emptySignals({ turn_index }),
      session_id, task_id: "local", previous_model: null, previous_tier: null,
      routing_enabled: true, tracker: new CacheTracker(),
    }).record;
    const a = make("resume", 1);
    first.append(a);
    first.append(make("other", 1));
    const resumed = new DecisionLog(path);
    const b = make("resume", 2);
    resumed.append(b);
    resumed.append(a);
    expect(resumed.readSession("resume").map(r => r.decision_id)).toEqual([a.decision_id, b.decision_id]);
    const receipt = buildReceipt("local", resumed.readSession("resume"), "google/gemini-3.8-flash", 5000);
    expect(receipt.decisions).toBe(2);
    expect(receipt.total_estimated_usd).toBeNull();
  });
});
