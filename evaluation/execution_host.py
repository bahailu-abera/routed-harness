"""Host-side disk preflight, interrupt handling and scoped Docker cleanup."""
from __future__ import annotations

import os
from pathlib import Path
import re
import selectors
import shutil
import signal
import subprocess
import time

GIB = 1024**3


def check_disk(root: Path, env: dict[str, str]) -> None:
    minimum = float(env.get('COPPERLINE_MIN_FREE_GIB', '20'))
    if not 0 < minimum < 100000:
        raise RuntimeError('COPPERLINE_MIN_FREE_GIB must be positive and finite')
    paths = [root]
    info = subprocess.run(['docker', 'info', '--format', '{{.DockerRootDir}}'],
                          capture_output=True, text=True, timeout=15, check=True)
    docker_root = Path(info.stdout.strip())
    if docker_root.is_absolute():
        paths.append(docker_root)
    for i, path in enumerate(paths):
        try:
            free = shutil.disk_usage(path).free / GIB
        except OSError:
            if i == 0:
                raise
            print(f'[copperline] Cannot inspect Docker storage {path}; check that filesystem separately.', flush=True)
            continue
        print(f'[copperline] free disk at {path}: {free:.1f} GiB (minimum {minimum:g})', flush=True)
        if free < minimum:
            raise RuntimeError(f'Insufficient disk space at {path}: {free:.1f} GiB')


def trial_projects(job_dir: Path) -> dict[str, Path]:
    """Match Harbor's per-trial Compose project names, never broad image filters."""
    if not job_dir.is_dir():
        return {}
    projects = {}
    for trial in job_dir.iterdir():
        if trial.is_dir() and re.fullmatch(r'[A-Za-z0-9_.-]+__[A-Za-z0-9]+', trial.name):
            project = re.sub(r'[^a-z0-9_-]', '', trial.name.lower()) + '__env-main'
            projects[project] = trial
    return projects


def recover_small_archive(container: str, remote: str, dest: Path,
                          cap: int = 32*1024*1024) -> None:
    """Retain bounded tar archives for leftovers; do not copy raw Pi logs."""
    if dest.exists():
        return
    tmp = dest.with_suffix('.partial')
    p = subprocess.Popen(['docker', 'cp', f'{container}:{remote}', '-'],
                         stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    try:
        assert p.stdout is not None
        end = time.monotonic() + 20
        total = 0
        with tmp.open('wb') as f, selectors.DefaultSelector() as sel:
            sel.register(p.stdout, selectors.EVENT_READ)
            while True:
                left = end-time.monotonic()
                if left <= 0:
                    raise TimeoutError(remote)
                if not sel.select(left):
                    raise TimeoutError(remote)
                chunk = os.read(p.stdout.fileno(), min(64*1024, cap-total+1))
                if not chunk:
                    break
                total += len(chunk)
                if total > cap:
                    raise RuntimeError(f'recovery archive exceeds {cap} bytes: {remote}')
                f.write(chunk)
        if p.wait(timeout=max(0.1, end-time.monotonic())) != 0:
            return  # optional path may not exist, e.g. pinned A/B traces
        tmp.replace(dest)
    finally:
        if p.poll() is None:
            p.kill()
            p.wait(timeout=5)
        if p.stdout is not None:
            p.stdout.close()
        tmp.unlink(missing_ok=True)


def cleanup_trial_containers(job_dir: Path) -> None:
    projects = trial_projects(job_dir)
    if not projects:
        return
    result = subprocess.run(
        ['docker', 'ps', '-a', '--format', '{{.ID}}\t{{.Names}}\t{{.Label "com.docker.compose.project"}}'],
        capture_output=True, text=True, timeout=15, check=True,
    )
    for line in result.stdout.splitlines():
        fields = line.split('\t')
        if len(fields) != 3:
            continue
        cid, name, label = fields
        project = label if label in projects else next((k for k in projects if name == k+'-1'), None)
        if project is None or not re.fullmatch(r'[0-9a-f]{12,64}', cid):
            continue
        trial = projects[project]
        print(f'[copperline] cleaning leftover trial container {name}', flush=True)
        try:
            subprocess.run(['docker', 'stop', '-t', '5', cid], timeout=20, check=False)
            recovered = trial / f'recovered-container-{cid}'
            recovered.mkdir(exist_ok=True)
            for remote, filename in (
                ('/logs/agent/copperline-traces', 'traces.tar'),
                ('/logs/agent/pi/sessions', 'sessions.tar'),
                ('/logs/agent/execution-events.jsonl', 'execution-events.tar'),
                ('/logs/agent/execution-status.json', 'execution-status.tar'),
                ('/logs/agent/copperline-workdir.json', 'workdir.tar'),
                ('/logs/agent/copperline-loaded.json', 'loaded.tar'),
            ):
                try:
                    recover_small_archive(cid, remote, recovered / filename)
                except (OSError, RuntimeError, TimeoutError, subprocess.SubprocessError) as exc:
                    print(f'[copperline] could not recover {remote}: {exc}', flush=True)
        except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
            print(f'[copperline] recovery failed for {name}: {exc}', flush=True)
        finally:
            # Even ENOSPC during recovery must not prevent container cleanup.
            # Never remove images, volumes, unrelated containers or host results.
            try:
                subprocess.run(['docker', 'rm', '-f', cid], timeout=30, check=True)
            except (OSError, subprocess.SubprocessError) as exc:
                print(f'[copperline] could not remove {name}: {exc}', flush=True)



def run_guarded(cmd: list[str], *, root: Path, job_dir: Path, env: dict[str, str]) -> int:
    check_disk(root, env)
    child = None
    def terminate(_signum, _frame):
        raise KeyboardInterrupt
    old_term = signal.signal(signal.SIGTERM, terminate)
    try:
        child = subprocess.Popen(cmd, cwd=root, env=env, start_new_session=True)
        return child.wait()
    except KeyboardInterrupt:
        if child is not None and child.poll() is None:
            print('[copperline] interrupt: requesting Harbor shutdown', flush=True)
            try:
                os.killpg(child.pid, signal.SIGINT)
                child.wait(timeout=15)
            except subprocess.TimeoutExpired:
                os.killpg(child.pid, signal.SIGKILL)
                child.wait(timeout=5)
            except ProcessLookupError:
                pass
        return 130
    finally:
        signal.signal(signal.SIGTERM, old_term)
        # Only after Harbor exits; never race its normal artifact collection.
        try:
            if child is not None and child.poll() is not None:
                cleanup_trial_containers(job_dir)
        except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
            print(f'[copperline] cleanup failed; inspect this job\'s containers: {exc}', flush=True)
