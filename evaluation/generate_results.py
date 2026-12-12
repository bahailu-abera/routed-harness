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
        vals = list(rewards.values())
        if not vals:
            return None
        return all(float(v) >= 1.0 for v in vals if v is not None)
    if isinstance(rewards, (int, float)):
        return float(rewards) >= 1.0
    return None


def classify_failure(result: dict) -> str:
    """Return task_failure | provider_failure | infrastructure_failure | passed | unknown."""
    passed = reward_passed(result.get("verifier_result"))
    exc = result.get("exception_info") or {}
    etype = (exc.get("exception_type") or "").lower()
    emsg = (exc.get("exception_message") or "").lower()

    if passed is True and not etype:
        return "passed"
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
    return sorted(job_root.rglob("result.json"))


def collect_traces(trial_dir: Path) -> list[dict]:
    rows: list[dict] = []
    for path in trial_dir.rglob("*.jsonl"):
        if "copperline" in str(path) or path.name.endswith(".jsonl"):
            # Prefer copperline decision traces; skip huge unrelated logs.
            if "copperline" in str(path) or path.parent.name in {
                "copperline-traces",
                "traces",
            }:
                rows.extend(load_jsonl(path))
    # Also check artifacts dirs commonly used by Harbor.
    for path in trial_dir.rglob("*.receipt.json"):
        # receipts are single JSON; ignore for call metrics
        pass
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


def usage_from_traces(rows: list[dict]) -> dict:
    uncached = cached = output = 0
    uncached_n = cached_n = output_n = 0
    costs: list[float] = []
    latencies: list[float] = []
    switches = 0
    repairs = 0
    models: dict[str, int] = {}
    for r in rows:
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
        if r.get("estimated_cost_usd") is not None:
            costs.append(float(r["estimated_cost_usd"]))
        if r.get("latency_ms") is not None:
            latencies.append(float(r["latency_ms"]))
    hit_rate = None
    if uncached_n or cached_n:
        total_in = uncached + cached
        hit_rate = (cached / total_in) if total_in else None
    return {
        "uncached_input_tokens": uncached if uncached_n else None,
        "cached_input_tokens": cached if cached_n else None,
        "output_tokens": output if output_n else None,
        "cache_hit_rate": hit_rate,
        "estimated_cost_usd": sum(costs) if costs else None,
        "median_latency_ms": statistics.median(latencies) if latencies else None,
        "switches": switches,
        "compatibility_repairs": repairs,
        "models": models,
        "decision_count": len(rows),
    }


def summarize_config(runs_dir: Path, config: str) -> dict:
    job_dirs = []
    if runs_dir.exists():
        # Prefer heldout-* job dirs; fall back to any subdir with result.json
        for child in sorted(runs_dir.iterdir()):
            if child.is_dir() and (
                child.name.startswith("heldout-") or find_trial_results(child)
            ):
                job_dirs.append(child)
    trials = []
    for job in job_dirs:
        for result_path in find_trial_results(job):
            result = load_json(result_path)
            if not result:
                continue
            trial_dir = result_path.parent
            traces = collect_traces(trial_dir)
            # Also pull traces copied next to result
            for alt in trial_dir.glob("**/*"):
                if alt.is_file() and alt.suffix == ".jsonl" and "copperline" in alt.name:
                    traces.extend(load_jsonl(alt))
            usage = usage_from_traces(traces)
            started = result.get("started_at")
            finished = result.get("finished_at")
            wall = None
            # Prefer timing blocks if present
            agent_exec = result.get("agent_execution") or {}
            if isinstance(agent_exec, dict) and agent_exec.get("duration_sec") is not None:
                wall = float(agent_exec["duration_sec"])
            trials.append(
                {
                    "task_name": result.get("task_name"),
                    "trial_name": result.get("trial_name"),
                    "path": str(result_path),
                    "passed": reward_passed(result.get("verifier_result")),
                    "class": classify_failure(result),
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
    costs = [
        t["usage"]["estimated_cost_usd"]
        for t in trials
        if t["usage"]["estimated_cost_usd"] is not None and t["passed"] is True
    ]
    cost_per_pass = (sum(costs) / len(costs)) if costs else None
    all_costs = [
        t["usage"]["estimated_cost_usd"]
        for t in trials
        if t["usage"]["estimated_cost_usd"] is not None
    ]
    latencies = [
        t["usage"]["median_latency_ms"]
        for t in trials
        if t["usage"]["median_latency_ms"] is not None
    ]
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
    cache_hit = (cached / (cached + uncached)) if has_token_data and (cached + uncached) else None

    return {
        "config": config,
        "trials": trials,
        "n_trials": n,
        "passed": passed,
        "pass_rate": pass_rate,
        "cost_per_pass_usd": cost_per_pass,
        "total_estimated_cost_usd": sum(all_costs) if all_costs else None,
        "cached_input_tokens": cached if has_token_data else None,
        "uncached_input_tokens": uncached if has_token_data else None,
        "output_tokens": output if has_token_data else None,
        "cache_hit_rate": cache_hit,
        "median_latency_ms": statistics.median(latencies) if latencies else None,
        "median_wall_sec": statistics.median(walls) if walls else None,
        "switches": switches if config == "Best" or switches else (switches if n else None),
        "classes": {
            k: sum(1 for t in trials if t["class"] == k)
            for k in (
                "passed",
                "task_failure",
                "provider_failure",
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
        "Metrics derived from Harbor `result.json` + exported Copperline traces.",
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
                n=s["n_trials"],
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
        if not s["trials"]:
            lines.append("_No trial results found yet._")
            lines.append("")
            continue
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
        "Notes: commercial cost estimates from `config/pricing.json` and provider-reported "
        "usage. Free-tier invoice $0.",
        "",
    ]

    args.out.write_text("\n".join(lines) + "\n")
    print(f"wrote {args.out}")

    if args.include_tuning:
        tlines = ["# TUNING_RESULTS.md", "", "Tuning runs only (`runs/tuning-*`).", ""]
        for config in ("A", "B", "Best"):
            s = summarize_config(args.runs_root / f"tuning-{config.lower()}", config)
            tlines.append(
                f"## {config}: passed {s['passed']}/{s['n_trials']} "
                f"cost/pass={fmt(s['cost_per_pass_usd'])} switches={fmt(s['switches'])}"
            )
        out_t = ROOT / "TUNING_RESULTS.md"
        out_t.write_text("\n".join(tlines) + "\n")
        print(f"wrote {out_t}")


if __name__ == "__main__":
    main()
