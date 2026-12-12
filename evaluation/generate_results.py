#!/usr/bin/env python3
"""Build RESULTS.md from Harbor job artifacts + Best copperline traces.

Does not invent metrics. Missing usage → "unknown".
Keeps tuning runs out of held-out RESULTS.md (reads runs/harbor-* only by default).
"""

from __future__ import annotations

import argparse
import json
import math
import statistics
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def load_json(path: Path) -> dict | None:
    if not path.exists():
        return None
    try:
        return json.loads(path.read_text())
    except json.JSONDecodeError:
        return None


def load_jsonl(path: Path) -> list[dict]:
    rows = []
    if not path.exists():
        return rows
    for line in path.read_text().splitlines():
        line = line.strip()
        if line:
            try:
                rows.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    return rows


def reward_passed(verifier_result: dict | None) -> bool | None:
    if not verifier_result:
        return None
    rewards = verifier_result.get("rewards")
    if rewards is None:
        return None
    if isinstance(rewards, dict):
        # Common Harbor shape: {"reward": 1.0} or named metrics.
        vals = [v for v in rewards.values() if v is not None]
        if not vals:
            return None
        return all(float(v) >= 1.0 for v in vals if v is not None)
    if isinstance(rewards, (int, float)):
        return float(rewards) >= 1.0
    return None


def classify_failure(result: dict, rows: list[dict] | None = None, terminal_status: dict | None = None) -> str:
    """Return task_failure | provider_failure | infrastructure_failure | passed | unknown."""
    passed = reward_passed(result.get("verifier_result"))
    exc = result.get("exception_info") or {}
    etype = (exc.get("exception_type") or "").lower()
    emsg = (exc.get("exception_message") or "").lower()

    if passed is True and not etype:
        return "passed"
    if terminal_status and terminal_status.get("reason") not in (None, "exit"):
        return "infrastructure_failure"
    last = (rows or [{}])[-1]
    if last.get("outcome") == "provider_error" or any("provider_http_" in str(e) for e in last.get("errors") or []):
        errors = last.get("errors") or []
        if any("quota" in str(e).lower() or "429" in str(e) for e in errors):
            return "quota_limited"
        return "provider_failure"
    if last.get("outcome") == "blocked":
        return "policy_blocked"
    provider_markers = (
        "auth",
        "rate",
        "apikey",
        "api_key",
        "modelnotfound",
        "apiusage",
        "provider",
        "quota",
        "429",
        "401",
        "403",
    )
    infra_markers = (
        "cancelled",
        "timeout",
        "docker",
        "environment",
        "build",
        "network",
        "connection",
        "oom",
    )
    blob = f"{etype} {emsg}"
    if "quota" in blob or "429" in blob or "rate limit" in blob:
        return "quota_limited"
    if any(m in blob for m in provider_markers):
        return "provider_failure"
    if any(m in blob for m in infra_markers):
        return "infrastructure_failure"
    if passed is False:
        return "task_failure"
    if etype:
        return "infrastructure_failure"
    return "unknown"


def find_trial_results(job_root: Path) -> list[Path]:
    return sorted(p for p in job_root.glob("*/result.json")
                  if (load_json(p) or {}).get("trial_name"))


def collect_traces(trial_dir: Path) -> list[dict]:
    rows: dict[str, dict] = {}
    for path in sorted(trial_dir.rglob("*.jsonl")):
        if path.parent.name != "copperline-traces":
            continue
        for row in load_jsonl(path):
            if row.get("decision_id") and isinstance(row.get("authorized"), dict):
                rows.setdefault(row["decision_id"], row)
    return sorted(rows.values(), key=lambda r: r.get("ts", ""))


def read_ids(filename: str) -> set[str]:
    return {line.split()[0].removeprefix("swe-rebench/")
            for line in (ROOT / filename).read_text().splitlines()
            if line.strip() and not line.lstrip().startswith("#")}


def seconds(block: dict) -> float | None:
    try:
        return (datetime.fromisoformat(block["finished_at"].replace("Z", "+00:00")) -
                datetime.fromisoformat(block["started_at"].replace("Z", "+00:00"))).total_seconds()
    except (KeyError, TypeError, ValueError, AttributeError):
        return None


def pinned_rows(trial_dir: Path) -> list[dict]:
    """Pi JSON event stream, one assistant completion per message_end; never merge artifact copies."""
    path = trial_dir / "agent" / "pi.txt"
    if not path.is_file():
        return []
    rows = []
    for line in path.open():
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if event.get("type") != "message_end":
            continue
        msg = event.get("message") or {}
        if msg.get("role") != "assistant":
            continue
        raw = msg.get("usage") or {}
        usage = {"raw": raw} if raw else None
        ref = f"{msg.get('provider')}/{msg.get('model')}"
        errors = []
        detail = str(msg.get("errorMessage") or msg.get("error") or "").lower()
        if msg.get("stopReason") == "error":
            errors.append("provider_stop_reason_error")
            if "429" in detail or "quota" in detail or "rate limit" in detail:
                errors.append("provider_http_429")
        rows.append({"authorized": {"model": ref, "switched": False},
                     "actual_provider": msg.get("provider"), "actual_model": msg.get("model"),
                     "actual_usage": usage, "outcome": "provider_error" if errors else None,
                     "errors": errors})
    return rows


def _renormalize_pi_usage(usage: dict) -> dict:
    """Recompute buckets from Pi raw usage when present (accounting-only correction)."""
    raw = usage.get("raw") if isinstance(usage.get("raw"), dict) else None
    if not raw:
        return usage
    if "cacheRead" not in raw and "cacheWrite" not in raw:
        return usage
    # Pi dialect: input is already uncached.
    fixed = dict(usage)
    if isinstance(raw.get("input"), (int, float)):
        fixed["uncached_input"] = int(raw["input"])
    if isinstance(raw.get("cacheRead"), (int, float)):
        fixed["cached_input"] = int(raw["cacheRead"])
    if isinstance(raw.get("cacheWrite"), (int, float)):
        fixed["cache_write"] = int(raw["cacheWrite"])
    if isinstance(raw.get("output"), (int, float)):
        fixed["output"] = int(raw["output"])
    if isinstance(raw.get("reasoning"), (int, float)):
        fixed["reasoning"] = int(raw["reasoning"])
    return fixed


def usage_from_traces(rows: list[dict], pricing: dict | None = None) -> dict:
    if pricing is None:
        pricing = (load_json(ROOT / "config" / "pricing.json") or {}).get("models", {})
    uncached = cached = output = 0
    uncached_n = cached_n = output_n = 0
    costs: list[float] = []
    latencies: list[float] = []
    switches = 0
    repairs = 0
    models: dict[str, int] = {}
    missing_cost = 0
    calls = 0
    for r in rows:
        if r.get("outcome") == "blocked":
            continue
        calls += 1
        if r.get("authorized", {}).get("switched"):
            switches += 1
        compat = r.get("compatibility") or {}
        if compat.get("compatibility_repair_applied"):
            repairs += 1
        m = r.get("actual_model") or (r.get("authorized") or {}).get("model") or "?"
        models[str(m)] = models.get(str(m), 0) + 1
        usage = _renormalize_pi_usage(r.get("actual_usage") or {})
        # Missing fields stay absent — never coerce to zero for aggregation.
        if usage.get("uncached_input") is not None:
            uncached += int(usage["uncached_input"])
            uncached_n += 1
        if usage.get("cached_input") is not None:
            cached += int(usage["cached_input"])
            cached_n += 1
        if usage.get("output") is not None:
            output += int(usage["output"])
            output_n += 1
        ref = f"{r.get('actual_provider')}/{r.get('actual_model')}"
        if ref not in pricing and not r.get("actual_provider"):
            ref = (r.get("authorized") or {}).get("model")
        if r.get("latency_ms") is not None:
            latencies.append(float(r["latency_ms"]))
        rates = pricing.get(ref)
        if rates and all(usage.get(k) is not None for k in ("uncached_input", "cached_input", "output")):
            parts = [usage["uncached_input"] * rates["uncached_input"],
                     usage["cached_input"] * rates["cached_input"], usage["output"] * rates["output"]]
            if rates.get("cache_creation") is not None:
                if usage.get("cache_write") is None:
                    missing_cost += 1
                    continue
                parts.append(usage["cache_write"] * rates["cache_creation"])
            if rates.get("reasoning_billed_as") == "separate":
                if usage.get("reasoning") is None:
                    missing_cost += 1
                    continue
                parts.append(usage["reasoning"] * rates["output"])
            costs.append(sum(parts) / 1_000_000)
        else:
            missing_cost += 1

    hit_rate = None
    if uncached_n and cached_n:
        total_in = uncached + cached
        hit_rate = (cached / total_in) if total_in else None
    return {
        "uncached_input_tokens": uncached if calls and uncached_n == calls else None,
        "cached_input_tokens": cached if calls and cached_n == calls else None,
        "output_tokens": output if calls and output_n == calls else None,
        "cache_hit_rate": hit_rate if uncached_n == cached_n == calls else None,
        "estimated_cost_usd": sum(costs) if costs and not missing_cost else None,
        "observed_partial_cost_usd": sum(costs) if costs else None,
        "missing_cost_calls": missing_cost,
        "median_latency_ms": statistics.median(latencies) if latencies else None,
        "call_latencies_ms": latencies,
        "switches": switches,
        "compatibility_repairs": repairs,
        "models": models,
        "decision_count": len(rows),
    }


def summarize_config(runs_dir: Path, config: str, *, tuning: bool = False) -> dict:
    allowed = read_ids("TUNING.md" if tuning else "HELDOUT.md")
    seen = set()
    job_dirs = []
    if runs_dir.exists():
        for child in sorted(runs_dir.iterdir(), key=lambda p: ((load_json(p / "result.json") or {}).get("started_at") or "9999", p.name)):
            if child.is_dir() and find_trial_results(child):
                job_dirs.append(child)
    trials = []
    for job in job_dirs:
        for result_path in find_trial_results(job):
            result = load_json(result_path)
            if not result:
                continue
            task = (result.get("task_name") or "").removeprefix("swe-rebench/")
            if task not in allowed or (result.get("config") or {}).get("install_only"):
                continue
            if not tuning and (task in seen or "after-fix" in job.name or "after_fix" in job.name or not result.get("finished_at")):
                continue
            seen.add(task)
            trial_dir = result_path.parent
            traces = collect_traces(trial_dir)
            if config != "Best" and not traces:
                traces = pinned_rows(trial_dir)
            snapshot = load_json(job / "pricing-snapshot.json")
            usage = usage_from_traces(traces, snapshot.get("models", {}) if snapshot else None)
            status = load_json(trial_dir / "agent" / "execution-status.json")
            started = result.get("started_at")
            finished = result.get("finished_at")
            agent_exec = result.get("agent_execution") or {}
            wall = seconds(result)
            trials.append(
                {
                    "task_name": result.get("task_name"),
                    "trial_name": result.get("trial_name"),
                    "path": str(result_path),
                    "passed": reward_passed(result.get("verifier_result")),
                    "class": classify_failure(result, traces, status),
                    "harbor_agent_usage": result.get("agent_result"),
                    "exception_type": (result.get("exception_info") or {}).get(
                        "exception_type"
                    ),
                    "agent_info": result.get("agent_info"),
                    "usage": usage,
                    "wall_sec": wall,
                    "started_at": started,
                    "finished_at": finished,
                }
            )

    n = len(trials)
    passed = sum(1 for t in trials if t["passed"] is True)
    pass_rate = (passed / n) if n else None
    all_costs = [
        t["usage"]["estimated_cost_usd"]
        for t in trials
        if t["usage"]["estimated_cost_usd"] is not None
    ]
    complete_cost = len(all_costs) == n and n > 0
    cost_per_pass = sum(all_costs) / passed if complete_cost and passed else None
    latencies = [v for t in trials for v in t["usage"]["call_latencies_ms"]]
    walls = [t["wall_sec"] for t in trials if t["wall_sec"] is not None]
    switches = sum(t["usage"]["switches"] for t in trials)
    cached = sum(
        t["usage"]["cached_input_tokens"] or 0
        for t in trials
        if t["usage"]["cached_input_tokens"] is not None
    )
    uncached = sum(
        t["usage"]["uncached_input_tokens"] or 0
        for t in trials
        if t["usage"]["uncached_input_tokens"] is not None
    )
    output = sum(
        t["usage"]["output_tokens"] or 0
        for t in trials
        if t["usage"]["output_tokens"] is not None
    )
    has_token_data = any(
        t["usage"]["uncached_input_tokens"] is not None
        or t["usage"]["cached_input_tokens"] is not None
        for t in trials
    )
    complete_cached = n > 0 and all(t["usage"]["cached_input_tokens"] is not None for t in trials)
    complete_uncached = n > 0 and all(t["usage"]["uncached_input_tokens"] is not None for t in trials)
    complete_output = n > 0 and all(t["usage"]["output_tokens"] is not None for t in trials)
    cache_hit = cached / (cached + uncached) if complete_cached and complete_uncached and cached + uncached else None

    return {
        "config": config,
        "trials": trials,
        "n_trials": n,
        "required_tasks": len(allowed),
        "missing_tasks": sorted(allowed - seen),
        "passed": passed,
        "pass_rate": pass_rate,
        "cost_per_pass_usd": cost_per_pass,
        "total_estimated_cost_usd": sum(all_costs) if complete_cost else None,
        "cached_input_tokens": cached if complete_cached else None,
        "uncached_input_tokens": uncached if complete_uncached else None,
        "output_tokens": output if complete_output else None,
        "cache_hit_rate": cache_hit,
        "median_latency_ms": statistics.median(latencies) if latencies else None,
        "median_wall_sec": statistics.median(walls) if walls else None,
        "switches": switches if n and all(t["usage"]["decision_count"] for t in trials) else None,
        "classes": {
            k: sum(1 for t in trials if t["class"] == k)
            for k in (
                "passed",
                "task_failure",
                "provider_failure",
                "quota_limited",
                "policy_blocked",
                "infrastructure_failure",
                "unknown",
            )
        },
    }


def fmt(v) -> str:
    if v is None:
        return "unknown"
    if isinstance(v, float):
        if math.isnan(v):
            return "unknown"
        if abs(v) >= 1:
            return f"{v:.4g}"
        return f"{v:.6g}"
    return str(v)


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--runs-root", type=Path, default=ROOT / "runs")
    p.add_argument("--out", type=Path, default=ROOT / "RESULTS.md")
    p.add_argument(
        "--include-tuning",
        action="store_true",
        help="Also summarize runs/tuning-* (written to TUNING_RESULTS.md by default).",
    )
    args = p.parse_args()

    lines = [
        "# RESULTS.md",
        "",
        "Held-out runs only (A / B / Best × 5 tasks from `HELDOUT.md`).",
        "Metrics derived from Harbor `result.json`, exported Copperline traces, and pinned Pi message-end usage.",
        "Only the first completed official trial per task is included; post-fix jobs must be reported separately.",
        "Missing trials are not scored as successful. Passed counts use the official total; pass rate uses attempted trials only. Missing attempts are listed below.",
        "Missing provider usage is reported as `unknown` — never fabricated.",
        "",
        "| Config | Passed | Pass rate | Cost / pass (est. USD) | Cached in | Uncached in | Output | Cache hit rate | Median latency (ms) | Median wall (s) | Switches |",
        "|--------|--------|-----------|-------------------------|-----------|-------------|--------|----------------|---------------------|-----------------|----------|",
    ]

    summaries = []
    for config in ("A", "B", "Best"):
        s = summarize_config(args.runs_root / f"harbor-{config.lower()}", config)
        summaries.append(s)
        lines.append(
            "| {config} | {passed}/{n} | {pr} | {cpp} | {c} | {u} | {o} | {chr_} | {lat} | {wall} | {sw} |".format(
                config=config,
                passed=s["passed"],
                n=s["required_tasks"],
                pr=fmt(s["pass_rate"]),
                cpp=fmt(s["cost_per_pass_usd"]),
                c=fmt(s["cached_input_tokens"]),
                u=fmt(s["uncached_input_tokens"]),
                o=fmt(s["output_tokens"]),
                chr_=fmt(s["cache_hit_rate"]),
                lat=fmt(s["median_latency_ms"]),
                wall=fmt(s["median_wall_sec"]),
                sw=fmt(s["switches"]),
            )
        )

    lines += ["", "## Failure classes", ""]
    for s in summaries:
        lines.append(
            f"- **{s['config']}**: {json.dumps(s['classes'])} "
            f"(total estimated commercial cost: {fmt(s['total_estimated_cost_usd'])})"
        )

    lines += ["", "## Trials", ""]
    for s in summaries:
        lines.append(f"### Config {s['config']}")
        lines.append(f"Attempted {s['n_trials']}/{s['required_tasks']} official tasks.\n")
        lines.append("| Task | Class | Passed | Est. cost | Switches | Exception |")
        lines.append("|------|-------|--------|-----------|----------|-----------|")
        for t in s["trials"]:
            lines.append(
                "| {task} | {cls} | {passed} | {cost} | {sw} | {exc} |".format(
                    task=t.get("task_name") or "?",
                    cls=t["class"],
                    passed=t["passed"],
                    cost=fmt(t["usage"]["estimated_cost_usd"]),
                    sw=t["usage"]["switches"],
                    exc=t.get("exception_type") or "",
                )
            )
        for task in s["missing_tasks"]:
            lines.append(f"| {task} | not_run | unknown | unknown | unknown | |")
        lines.append("")

    pin = load_json(ROOT / "evaluation" / "dataset_pin.json") or {}
    best = load_json(ROOT / "evaluation" / "BEST_ENGINE.json")
    lines += [
        "## Pins",
        "",
        f"- Harbor: **0.20.0**",
        f"- Pi: **@earendil-works/pi-coding-agent@1.8.0**",
        f"- Dataset: `{pin.get('dataset', 'swe-rebench/swe-rebench-leaderboard')}` "
        f"@ `{pin.get('ref_resolved', 'unknown')}`",
        f"- Best engine: "
        + (
            f"**{best['engine']}** (frozen {best.get('frozen_at', '?')})"
            if best
            else "_not frozen yet_"
        ),
        "",
        "Notes: reference cost estimates use provider-reported usage and the job pricing snapshot when available. "
        "Actual billed spend must be verified separately on provider dashboards.",
        "",
    ]

    args.out.write_text("\n".join(lines) + "\n")
    print(f"wrote {args.out}")

    if args.include_tuning:
        tlines = ["# TUNING_RESULTS.md", "", "Tuning runs only (`runs/tuning-*`).", ""]
        for config in ("A", "B", "Best"):
            s = summarize_config(args.runs_root / f"tuning-{config.lower()}", config, tuning=True)
            tlines.append(
                f"## {config}: passed {s['passed']}/{s['n_trials']} "
                f"cost/pass={fmt(s['cost_per_pass_usd'])} switches={fmt(s['switches'])}"
            )
        out_t = ROOT / "TUNING_RESULTS.md"
        out_t.write_text("\n".join(tlines) + "\n")
        print(f"wrote {out_t}")


if __name__ == "__main__":
    main()
