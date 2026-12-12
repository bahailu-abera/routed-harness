#!/usr/bin/env python3
"""Preflight checks before held-out Harbor evaluation.

Does not run held-out tasks. Exits non-zero on hard failures.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HARBOR = shutil.which("harbor") or "harbor"


def ok(msg: str) -> None:
    print(f"[ok] {msg}")


def warn(msg: str) -> None:
    print(f"[warn] {msg}")


def fail(msg: str) -> None:
    print(f"[fail] {msg}", file=sys.stderr)


def main() -> int:
    errors = 0

    # Harbor pin
    ver = subprocess.check_output([HARBOR, "--version"], text=True).strip()
    if ver != "0.20.0":
        fail(f"Harbor version {ver} != 0.20.0")
        errors += 1
    else:
        ok(f"Harbor {ver}")

    # HELDOUT
    heldout = ROOT / "HELDOUT.md"
    ids = [
        ln.split()[0]
        for ln in heldout.read_text().splitlines()
        if ln.strip() and not ln.strip().startswith("#")
    ]
    expected = [
        "nesquena__hermes-webui-330_interface",
        "pyinfra-dev__pyinfra-1679_interface",
        "copier-org__copier-2646",
        "olofk__fusesoc-776_interface",
        "sigma67__ytmusicapi-909_interface",
    ]
    if ids != expected:
        fail(f"HELDOUT.md mismatch: {ids}")
        errors += 1
    else:
        ok(f"HELDOUT.md has 5 official IDs")

    tuning = ROOT / "TUNING.md"
    t_ids = [
        ln.split()[0]
        for ln in tuning.read_text().splitlines()
        if ln.strip() and not ln.strip().startswith("#")
    ]
    if any(t in expected for t in t_ids):
        fail("TUNING.md overlaps HELDOUT.md")
        errors += 1
    else:
        ok(f"TUNING.md disjoint ({len(t_ids)} tasks)")

    pin = json.loads((ROOT / "evaluation" / "dataset_pin.json").read_text())
    ok(
        f"dataset pin {pin['dataset']} @ {pin['ref_resolved'][:18]}… "
        f"({pin['task_count_in_dataset']} tasks)"
    )

    # Credentials present (do not print values)
    env_file = ROOT / ".env"
    keys_needed = ["GEMINI_API_KEY", "OPENROUTER_API_KEY"]
    present = {}
    if env_file.exists():
        for line in env_file.read_text().splitlines():
            if "=" in line and not line.strip().startswith("#"):
                k, _, v = line.partition("=")
                present[k.strip()] = bool(v.strip())
    for k in keys_needed:
        if os.environ.get(k) or present.get(k):
            ok(f"{k} present (value not logged)")
        else:
            fail(f"{k} missing")
            errors += 1

    # Harbor lives outside the project venv (uv tool). Use its interpreter / CLI.
    harbor_bin = Path(shutil.which(HARBOR) or HARBOR).resolve()
    candidates = [
        harbor_bin.parent / "python",
        Path("/home/bahailu/.local/share/uv/tools/harbor/bin/python"),
    ]
    py = next((c for c in candidates if c.exists()), None)
    if not py:
        fail("Harbor python interpreter not found (do not reinstall; locate uv tool env)")
        errors += 1
    else:
        ok(f"Harbor python: {py}")
        r = subprocess.run(
            [
                str(py),
                "-c",
                "from evaluation.harbor_pi_agent import CopperlinePi; "
                "print(CopperlinePi.__name__)",
            ],
            cwd=ROOT,
            env={**os.environ, "PYTHONPATH": str(ROOT)},
            capture_output=True,
            text=True,
        )
        if r.returncode != 0:
            fail(f"adapter import failed: {r.stderr.strip()}")
            errors += 1
        else:
            ok(f"adapter import {r.stdout.strip()}")

        # Validate A/B/Best job YAMLs with Harbor's JobConfig (not project venv).
        for name in ("A", "B", "Best"):
            yaml_path = ROOT / "evaluation" / "jobs" / f"{name}.yaml"
            r = subprocess.run(
                [
                    str(py),
                    "-c",
                    "import yaml; from pathlib import Path; "
                    "from harbor.models.job.config import JobConfig; "
                    f"p=Path({str(yaml_path)!r}); "
                    "JobConfig.model_validate(yaml.safe_load(p.read_text())); "
                    "print('ok')",
                ],
                cwd=ROOT,
                capture_output=True,
                text=True,
            )
            if r.returncode != 0 or "ok" not in r.stdout:
                fail(f"JobConfig validate {name}.yaml failed: {r.stderr.strip() or r.stdout}")
                errors += 1
            else:
                ok(f"JobConfig validate evaluation/jobs/{name}.yaml")

    # Unit tests + typecheck
    for cmd, label in (
        (["npm", "run", "typecheck"], "typecheck"),
        (["npm", "test"], "unit tests"),
    ):
        r = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True)
        if r.returncode != 0:
            fail(f"{label} failed")
            print(r.stdout[-500:], file=sys.stderr)
            print(r.stderr[-500:], file=sys.stderr)
            errors += 1
        else:
            ok(label)

    # Cross-provider traces from prior local experiment
    g2g = ROOT / "traces" / "compat-g2g.jsonl"
    if g2g.exists():
        rows = [
            json.loads(l)
            for l in g2g.read_text().splitlines()
            if l.strip()
        ]
        repaired = [
            r
            for r in rows
            if (r.get("compatibility") or {}).get("compatibility_repair_applied")
        ]
        providers = {r.get("actual_provider") for r in rows}
        if "groq" in providers and "google" in providers and repaired:
            ok(
                f"cross-provider+thought-signature evidence in traces/compat-g2g.jsonl "
                f"({len(repaired)} repaired calls)"
            )
        else:
            warn("compat-g2g.jsonl present but incomplete evidence")
    else:
        warn("missing traces/compat-g2g.jsonl — re-run experiments/cross-provider-compat")

    best = ROOT / "evaluation" / "BEST_ENGINE.json"
    if best.exists():
        ok(f"Best frozen: {json.loads(best.read_text()).get('engine')}")
    else:
        warn("Best engine not frozen yet (evaluation/BEST_ENGINE.json)")

    # Dry-run print-config for one held-out task
    r = subprocess.run(
        [
            sys.executable,
            str(ROOT / "evaluation" / "run_harbor.py"),
            "--config",
            "A",
            "--task",
            expected[0],
            "--dry-run",
            "--print-config",
        ],
        cwd=ROOT,
        capture_output=True,
        text=True,
        env={**os.environ, "PYTHONPATH": str(ROOT)},
    )
    # print-config may still exit 0 via harbor
    if "swe-rebench/nesquena__hermes-webui-330_interface" in (r.stdout + r.stderr):
        ok("Harbor print-config includes prefixed held-out task name")
    else:
        # dry-run with print-config invokes harbor; check command.txt
        cmd_txt = (ROOT / "runs" / "harbor-a" / "command.txt").read_text()
        if "swe-rebench/nesquena__hermes-webui-330_interface" in cmd_txt:
            ok("runner maps HELDOUT id → swe-rebench/<id> include")
        else:
            fail("held-out include mapping not verified")
            errors += 1
            print(r.stdout[-400:], r.stderr[-400:])

    if errors:
        fail(f"{errors} preflight error(s)")
        return 1
    ok("preflight passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
