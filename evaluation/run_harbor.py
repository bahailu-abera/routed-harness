#!/usr/bin/env python3
"""Reproducible Harbor 0.20.0 runner for configurations A, B, and Best.

Uses ``evaluation.harbor_pi_agent:CopperlinePi``:
  - pins @earendil-works/pi-coding-agent@1.8.0
  - loads Copperline (+ gemini compatibility) only for Best
  - writes /logs/agent/copperline-loaded.json as load evidence

Dataset: swe-rebench/swe-rebench-leaderboard (Harbor package registry).
HELDOUT.md IDs are short names; Harbor include filters use ``swe-rebench/<id>``.

Examples:
  python evaluation/run_harbor.py --config A --dry-run
  python evaluation/run_harbor.py --config A --task nesquena__hermes-webui-330_interface
  python evaluation/run_harbor.py --config Best --engine rules --tasks HELDOUT.md -n 1
  python evaluation/run_harbor.py --all-heldout --engine rules
  python evaluation/run_harbor.py --resume runs/harbor-a/heldout-a
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
from pathlib import Path

if __package__:
    from .execution_host import run_guarded
else:
    from execution_host import run_guarded

ROOT = Path(__file__).resolve().parents[1]
HARBOR = shutil.which("harbor") or "harbor"
DATASET_PIN = ROOT / "evaluation" / "dataset_pin.json"
BEST_ENGINE_FILE = ROOT / "evaluation" / "BEST_ENGINE.json"
DEFAULT_DATASET = "swe-rebench/swe-rebench-leaderboard"
PACKAGE_ORG_PREFIX = "swe-rebench/"


def read_task_ids(path: Path) -> list[str]:
    if not path.exists():
        raise SystemExit(
            f"{path} not found. Wait for the shared HELDOUT.md list; do not invent IDs."
        )
    ids: list[str] = []
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        ids.append(line.split()[0])
    if not ids:
        raise SystemExit(f"{path} has no task ids")
    return ids


def load_dataset_pin() -> dict:
    if DATASET_PIN.exists():
        return json.loads(DATASET_PIN.read_text())
    return {
        "dataset": DEFAULT_DATASET,
        "ref_resolved": "latest",
        "ref_requested": "latest",
    }


def to_harbor_task_name(task_id: str) -> str:
    """Map HELDOUT short id → Harbor PackageTaskId name."""
    if task_id.startswith(PACKAGE_ORG_PREFIX):
        return task_id
    return f"{PACKAGE_ORG_PREFIX}{task_id}"


def frozen_best_engine(cli_engine: str | None) -> str:
    if BEST_ENGINE_FILE.exists():
        data = json.loads(BEST_ENGINE_FILE.read_text())
        eng = data.get("engine")
        if eng in ("rules", "weighted"):
            if cli_engine and cli_engine != eng:
                print(
                    f"warning: ignoring --engine={cli_engine}; "
                    f"frozen Best engine is {eng} ({BEST_ENGINE_FILE})",
                    file=sys.stderr,
                )
            return eng
    return cli_engine or "rules"


def harbor_version() -> str:
    return subprocess.check_output([HARBOR, "--version"], text=True).strip()


def build_cmd(
    *,
    config: str,
    task_ids: list[str],
    engine: str,
    out: Path,
    job_name: str,
    n_concurrent: int,
    dataset: str,
    dataset_ref: str,
    max_retries: int,
    timeout_multiplier: float,
    print_config: bool,
    install_only: bool,
    tuning: bool = False,
) -> tuple[list[str], dict]:
    job_yaml = ROOT / "evaluation" / "jobs" / f"{config}.yaml"
    if not job_yaml.exists():
        raise SystemExit(f"missing {job_yaml}")

    models = json.loads((ROOT / "config" / "models.json").read_text())
    strong = models["pool"]["strong"]["ref"]
    economy = models["pool"]["economy"]["ref"]
    virtual = f"{models['virtual_model']['provider']}/{models['virtual_model']['id']}"

    if config == "A":
        model = strong
        aks = [
            "version=1.8.0",
            "load_extension=false",
            "routing=off",
            "thinking=medium",
        ]
    elif config == "B":
        model = economy
        aks = [
            "version=1.8.0",
            "load_extension=false",
            "routing=off",
            "thinking=low",
        ]
    else:
        model = virtual
        aks = [
            "version=1.8.0",
            "load_extension=true",
            "routing=on",
            f"copperline_engine={engine}",
            f"extension_root={ROOT}",
            "thinking=medium",
        ]

    harbor_names = [to_harbor_task_name(t) for t in task_ids]
    include_flags: list[str] = []
    for name in harbor_names:
        include_flags.extend(["-i", name])

    dataset_arg = f"{dataset}@{dataset_ref}"

    cmd = [
        HARBOR,
        "run",
        "-c",
        str(job_yaml),
        "-a",
        "evaluation.harbor_pi_agent:CopperlinePi",
        "-m",
        model,
        "-d",
        dataset_arg,
        "-n",
        str(n_concurrent),
        "-o",
        str(out),
        "--job-name",
        job_name,
        "--env-file",
        str(ROOT / ".env"),
        "--max-retries",
        str(max_retries),
        "--timeout-multiplier",
        str(timeout_multiplier),
        # Preserve agent logs / copperline artifacts for RESULTS.
        "--artifact",
        "/logs/agent/copperline-loaded.json",
        "--artifact",
        "/logs/agent/copperline-traces",
        "--artifact",
        "/logs/agent/pi",
        "--agent-include-logs",
        "copperline-loaded.json",
        "--agent-include-logs",
        "copperline-traces/**",
        "--agent-include-logs",
        "pi/**",
        "--agent-include-logs",
        "execution-events.jsonl",
        "--agent-include-logs",
        "execution-status.json",
        "--agent-include-logs",
        "copperline-workdir.json",
        *include_flags,
    ]
    for ak in aks:
        cmd.extend(["--ak", ak])
    if config == "Best":
        cmd.extend(["--ae", f"COPPERLINE_ENGINE={engine}"])
        cmd.extend(["--ae", "COPPERLINE_ROUTING=on"])
    else:
        cmd.extend(["--ae", "COPPERLINE_ROUTING=off"])

    # Held-out disables experimental force_sequence inside the extension.
    if tuning:
        cmd.extend(["--ae", "COPPERLINE_EVAL_MODE=tuning"])
    else:
        cmd.extend(["--ae", "COPPERLINE_EVAL_MODE=heldout"])
        cmd.extend(["--ae", "COPPERLINE_ALLOW_FORCE_SEQUENCE=0"])

    if print_config:
        cmd.append("--print-config")
    if install_only:
        cmd.append("--install-only")

    meta = {
        "config": config,
        "model": model,
        "tasks_short": task_ids,
        "tasks_harbor": harbor_names,
        "dataset": dataset,
        "dataset_ref": dataset_ref,
        "job_name": job_name,
        "jobs_dir": str(out),
        "command": cmd,
        "harbor_version": harbor_version(),
        "pi_package": "@earendil-works/pi-coding-agent@1.8.0",
        "adapter": "evaluation.harbor_pi_agent:CopperlinePi",
        "engine": engine if config == "Best" else None,
        "max_retries": max_retries,
        "timeout_multiplier": timeout_multiplier,
        "n_concurrent": n_concurrent,
        "infra_retries_doc": "evaluation/INFRA_RETRIES.md",
    }
    return cmd, meta


def write_meta(out: Path, meta: dict) -> None:
    out.mkdir(parents=True, exist_ok=True)
    # Strip secrets if any env leaked into command accidentally.
    safe = dict(meta)
    safe_cmd = [c for c in meta["command"] if not _looks_like_secret(c)]
    safe["command"] = safe_cmd
    (out / "runner-meta.json").write_text(json.dumps(safe, indent=2) + "\n")
    (out / "command.txt").write_text(" ".join(shlex.quote(p) for p in meta["command"]) + "\n")


def _looks_like_secret(value: str) -> bool:
    low = value.lower()
    return any(s in low for s in ("api_key=", "apikey=", "gsk_", "sk-or-", "aq."))


def _harbor_env(*, tuning: bool = False) -> dict[str, str]:
    env = dict(os.environ)
    parts = [str(ROOT)]
    existing = env.get("PYTHONPATH", "")
    if existing:
        parts.append(existing)
    env["PYTHONPATH"] = os.pathsep.join(parts)
    env_file = ROOT / ".env"
    if env_file.exists():
        for line in env_file.read_text().splitlines():
            if not line.strip() or line.strip().startswith("#") or "=" not in line:
                continue
            k, _, v = line.partition("=")
            env.setdefault(k.strip(), v.strip().strip('"').strip("'"))
    if not tuning:
        env["COPPERLINE_EVAL_MODE"] = "heldout"
        env.pop("COPPERLINE_FORCE_SEQUENCE", None)
        env["COPPERLINE_ALLOW_FORCE_SEQUENCE"] = "0"
    else:
        env.setdefault("COPPERLINE_EVAL_MODE", "tuning")
    return env


def run_one(args: argparse.Namespace, config: str, task_ids: list[str]) -> int:
    pin = load_dataset_pin()
    dataset = args.dataset or pin.get("dataset") or DEFAULT_DATASET
    dataset_ref = args.dataset_version or pin.get("ref_resolved") or "latest"

    engine = frozen_best_engine(args.engine) if config == "Best" else (args.engine or "rules")

    out_base = "tuning" if args.tuning else "harbor"
    out = ROOT / "runs" / f"{out_base}-{config.lower()}"
    if args.job_name:
        job_name = args.job_name
    elif args.tuning:
        job_name = f"tuning-{config.lower()}"
    elif len(task_ids) == 1:
        job_name = f"{'heldout' if not args.tuning else 'tuning'}-{config.lower()}-{task_ids[0]}"
    else:
        job_name = f"{'heldout' if not args.tuning else 'tuning'}-{config.lower()}"

    cmd, meta = build_cmd(
        config=config,
        task_ids=task_ids,
        engine=engine,
        out=out,
        job_name=job_name,
        n_concurrent=args.n_concurrent,
        dataset=dataset,
        dataset_ref=dataset_ref,
        max_retries=args.max_retries,
        timeout_multiplier=args.timeout_multiplier,
        print_config=args.print_config,
        install_only=args.install_only,
        tuning=args.tuning,
    )
    meta["tuning"] = args.tuning
    if not re.fullmatch(r"[A-Za-z0-9_.-]+", job_name) or job_name in (".", ".."):
        raise SystemExit(f"Unsafe job name: {job_name!r}")
    job_dir = out / job_name
    if not args.dry_run and not args.print_config and job_dir.exists():
        raise SystemExit(f"Job already exists: {job_dir}. Use --resume or a new --job-name.")
    write_meta(out, meta)

    print(
        json.dumps(
            {
                k: meta[k]
                for k in (
                    "config",
                    "model",
                    "harbor_version",
                    "dataset",
                    "dataset_ref",
                    "tasks_short",
                    "job_name",
                    "engine",
                )
            },
            indent=2,
        )
    )
    print("command:", " ".join(shlex.quote(p) for p in cmd))

    if args.dry_run and not args.print_config:
        return 0

    if args.print_config:
        return subprocess.call(cmd, cwd=ROOT, env=_harbor_env(tuning=args.tuning))
    return run_guarded(cmd, root=ROOT, job_dir=job_dir, env=_harbor_env(tuning=args.tuning))


def resume_job(job_path: Path, filter_errors: list[str]) -> int:
    if not job_path.exists():
        raise SystemExit(f"job path not found: {job_path}")
    cmd = [HARBOR, "job", "resume", "-p", str(job_path)]
    for err in filter_errors:
        cmd.extend(["-f", err])
    print("command:", " ".join(shlex.quote(p) for p in cmd))
    # Resume inherits job env; still clear force sequence on the host process.
    return run_guarded(cmd, root=ROOT, job_dir=job_path.resolve(),
                       env=_harbor_env(tuning=job_path.parent.name.startswith("tuning-")))


def freeze_best(engine: str, notes: str) -> None:
    if engine not in ("rules", "weighted"):
        raise SystemExit("--freeze-best requires rules|weighted")
    payload = {
        "engine": engine,
        "frozen_at": __import__("datetime").datetime.utcnow().isoformat() + "Z",
        "notes": notes,
        "pi_package": "@earendil-works/pi-coding-agent@1.8.0",
        "harbor_version": harbor_version(),
        "dataset": load_dataset_pin().get("dataset"),
        "dataset_ref": load_dataset_pin().get("ref_resolved"),
    }
    BEST_ENGINE_FILE.write_text(json.dumps(payload, indent=2) + "\n")
    print(f"froze Best engine → {BEST_ENGINE_FILE}")
    print(json.dumps(payload, indent=2))


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--config", choices=["A", "B", "Best"])
    p.add_argument("--tasks", type=Path, default=ROOT / "HELDOUT.md")
    p.add_argument(
        "--task",
        action="append",
        default=[],
        help="Run only this short task id (repeatable). Overrides --tasks file selection.",
    )
    p.add_argument("--engine", choices=["rules", "weighted"], default=None)
    p.add_argument("--dataset", default=None, help="Override dataset name")
    p.add_argument(
        "--dataset-version",
        default=None,
        help="Override dataset ref (default: pinned sha256 from evaluation/dataset_pin.json)",
    )
    p.add_argument("-n", "--n-concurrent", type=int, default=1)
    p.add_argument(
        "--max-retries",
        type=int,
        default=0,
        help="Harbor infra retries (default 0). See evaluation/INFRA_RETRIES.md",
    )
    p.add_argument("--timeout-multiplier", type=float, default=1.0)
    p.add_argument("--job-name", default=None)
    p.add_argument("--dry-run", action="store_true")
    p.add_argument("--tuning", action="store_true", help="Write under runs/tuning-*")
    p.add_argument("--print-config", action="store_true")
    p.add_argument("--install-only", action="store_true", help="Harbor agent install smoke")
    p.add_argument(
        "--all-heldout",
        action="store_true",
        help="Run A, B, and Best on every HELDOUT.md id (15 trials).",
    )
    p.add_argument(
        "--resume",
        type=Path,
        default=None,
        help="Resume an interrupted Harbor job directory (does not overwrite completed trials).",
    )
    p.add_argument(
        "--resume-filter",
        action="append",
        default=["CancelledError"],
        help="Exception types to clear before resume (default: CancelledError)",
    )
    p.add_argument(
        "--freeze-best",
        choices=["rules", "weighted"],
        default=None,
        help="Write evaluation/BEST_ENGINE.json and exit (after tuning).",
    )
    p.add_argument("--freeze-notes", default="")
    args = p.parse_args()

    if args.freeze_best:
        freeze_best(args.freeze_best, args.freeze_notes)
        return

    if args.resume:
        raise SystemExit(resume_job(args.resume, args.resume_filter))

    if args.all_heldout:
        if args.tuning:
            raise SystemExit("--all-heldout is for HELDOUT.md only; use --tuning separately")
        task_ids = read_task_ids(ROOT / "HELDOUT.md")
        if len(task_ids) != 5:
            raise SystemExit(f"expected 5 held-out IDs, found {len(task_ids)}")
        rc = 0
        for config in ("A", "B", "Best"):
            args.config = config
            result = run_one(args, config, task_ids)
            if result != 0:
                rc = result
                print(f"config {config} exited {result}", file=sys.stderr)
        raise SystemExit(rc)

    if not args.config:
        raise SystemExit("--config is required (or use --all-heldout / --resume / --freeze-best)")

    if args.task:
        task_ids = args.task
    else:
        task_ids = read_task_ids(args.tasks)

    raise SystemExit(run_one(args, args.config, task_ids))


if __name__ == "__main__":
    main()
