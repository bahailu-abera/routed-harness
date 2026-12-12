#!/usr/bin/env python3
"""Linux execution guard for Harbor Pi. No provider SDKs or network required.

Pi's shellPath points to this executable (invoked with -c). The adapter also
uses its `pi` mode to supervise the complete JSON event stream. This is an
accidental-resource-use guard, NOT a shell security sandbox.
"""
from __future__ import annotations

import argparse
import ctypes
import json
import os
from pathlib import Path
import selectors
import shlex
import signal
import subprocess
import sys
import time

CHUNK = 16 * 1024
LOG_DIR = Path('/logs/agent')


def limit(name: str, default: int, minimum: int = 1) -> int:
    raw = os.environ.get(name, str(default))
    value = int(raw)
    if value < minimum:
        raise ValueError(f'{name} must be >= {minimum}')
    return value


def record(path: Path, **fields) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('a', encoding='utf-8') as f:
        f.write(json.dumps({'ts': time.time(), **fields}) + '\n')


def within(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def outside_repo(token: str, cwd: Path, root: Path) -> bool:
    # Recognize literal absolute paths and parent traversals, not arbitrary
    # regexes, source text, variable expansions or shell syntax.
    if not (token.startswith('/') or token == '..' or token.startswith('../')
            or '/..' in token or token.startswith('~')):
        return False
    p = Path(token).expanduser()
    p = (cwd / p).resolve() if not p.is_absolute() else p.resolve()
    return not within(p, root)


def recursive_search_blocked(command: str, cwd: Path, root: Path) -> bool:
    """Conservative heuristic; time/output limits cover commands it misses."""
    try:
        lexer = shlex.shlex(command, posix=True, punctuation_chars='|&;()<>')
        lexer.whitespace_split = True
        lexer.commenters = ''
        tokens = list(lexer)
    except ValueError:
        return False  # let Bash report syntax errors
    commands = {'find', 'rg', 'fd', 'fdfind', 'du', 'tree'}
    recursive = any(Path(t).name in commands for t in tokens)
    if not recursive:
        names = {Path(t).name for t in tokens}
        if names.intersection({'grep', 'egrep', 'fgrep', 'ls'}):
            recursive = any(
                t in ('--recursive', '--dereference-recursive') or
                (t.startswith('-') and not t.startswith('--') and
                 ('R' in t[1:] or ('r' in t[1:] and names.intersection({'grep', 'egrep', 'fgrep'}))))
                for t in tokens
            )
    return recursive and (
        not within(cwd.resolve(), root) or
        any(outside_repo(t, cwd, root) for t in tokens)
    )


def enable_subreaper() -> None:
    # Linux: adopt orphaned grandchildren (including nested tool process groups)
    # so aborting Pi cannot leave a detached command modifying the repository.
    if sys.platform.startswith('linux'):
        libc = ctypes.CDLL(None, use_errno=True)
        if libc.prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
            raise OSError(ctypes.get_errno(), 'cannot enable child subreaper')


def descendants() -> dict[int, str]:
    """Return descendants of this supervisor, with /proc start-time identities."""
    rows = {}
    for p in Path('/proc').iterdir():
        if not p.name.isdigit():
            continue
        try:
            stat = (p / 'stat').read_text().rsplit(')', 1)[1].split()
            rows[int(p.name)] = (int(stat[1]), stat[19])  # PPID, starttime
        except (OSError, IndexError, ValueError):
            continue
    owned = {os.getpid()}
    while True:
        more = {pid for pid, (ppid, _) in rows.items() if ppid in owned} - owned
        if not more:
            return {pid: rows[pid][1] for pid in owned if pid != os.getpid()}
        owned.update(more)


def signal_descendants(signum: int) -> None:
    for pid, identity in descendants().items():
        try:
            stat = Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()
            if stat[19] == identity and stat[0] != 'Z':
                os.kill(pid, signum)
        except (OSError, IndexError, ValueError):
            pass


def stop_group(child: subprocess.Popen) -> None:
    # Also signal nested/detached tool process groups, not just the Pi group.
    if child.poll() is not None and not descendants():
        return
    signal_descendants(signal.SIGTERM)
    try:
        os.killpg(child.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    deadline = time.monotonic() + 0.5
    while time.monotonic() < deadline:
        child.poll()
        if not descendants():
            return
        time.sleep(0.025)
    signal_descendants(signal.SIGKILL)
    try:
        os.killpg(child.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


def reap_adopted() -> None:
    # The primary child has already been reaped through Popen.wait().
    deadline = time.monotonic() + 0.5
    while time.monotonic() < deadline:
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
            if pid == 0:
                time.sleep(0.025)
        except ChildProcessError:
            return


def supervise(argv: list[str], *, timeout: int, max_bytes: int, consume):
    """Read bounded chunks; never accumulate a tool's full output in RAM."""
    start = time.monotonic()
    total = 0
    reason = 'exit'
    interrupted = None
    def on_signal(signum, _frame):
        nonlocal interrupted
        interrupted = signum
    old = {s: signal.signal(s, on_signal) for s in (signal.SIGTERM, signal.SIGINT)}
    child = None
    try:
        enable_subreaper()
        child = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                 stderr=subprocess.STDOUT, start_new_session=True)
        assert child.stdout is not None
        with selectors.DefaultSelector() as sel:
            sel.register(child.stdout, selectors.EVENT_READ)
            while True:
                if interrupted is not None:
                    reason = 'signal'
                    break
                remaining = timeout - (time.monotonic() - start)
                if remaining <= 0:
                    reason = 'timeout'
                    break
                ready = sel.select(min(0.2, remaining))
                if not ready:
                    continue
                # Read at most one byte beyond the allowed budget to detect it.
                data = os.read(child.stdout.fileno(), min(CHUNK, max_bytes - total + 1))
                if not data:
                    # A command can close stdout and still run forever.
                    while child.poll() is None and interrupted is None and time.monotonic() - start < timeout:
                        time.sleep(0.05)
                    if interrupted is not None:
                        reason = 'signal'
                    elif child.poll() is None:
                        reason = 'timeout'
                    break
                allowed = max(0, max_bytes - total)
                total += len(data)
                if allowed and not consume(data[:allowed]):
                    reason = 'output_limit'
                    break
                if total > max_bytes:
                    reason = 'output_limit'
                    break
    except OSError:
        reason = 'io_error'
        raise
    finally:
        if child is not None:
            # Do not leave background tasks behind after a tool/agent exits.
            stop_group(child)
            child.wait(timeout=5)
            reap_adopted()
            if child.stdout is not None:
                child.stdout.close()
        for s, handler in old.items():
            signal.signal(s, handler)
    code = child.returncode if child is not None else 125
    if reason == 'timeout': code = 124
    elif reason == 'output_limit': code = 125
    elif reason == 'signal': code = 128 + (interrupted or signal.SIGTERM)
    elif code < 0: code = 128 - code
    return {'reason': reason, 'exit_code': code, 'elapsed_ms': round((time.monotonic()-start)*1000),
            'output_bytes': total}


def shell_main(argv: list[str]) -> int:
    # Pi invokes shellPath as <path> -c <command> (accept combined -lc too).
    if len(argv) < 2 or not argv[0].startswith('-') or 'c' not in argv[0][1:]:
        print('Copperline: expected shell invocation -c COMMAND', file=sys.stderr)
        return 125
    cmd = argv[1]
    root = Path(os.environ['COPPERLINE_REPO_DIR']).resolve()
    cwd = Path.cwd().resolve()
    log = Path(os.environ.get('COPPERLINE_EXECUTION_LOG', str(LOG_DIR/'execution-events.jsonl')))
    if recursive_search_blocked(cmd, cwd, root):
        record(log, kind='bash', reason='outside_repo_search', exit_code=125, elapsed_ms=0, output_bytes=0)
        print('Copperline: recursive search outside repository refused. Use a targeted search inside the repository.', file=sys.stderr)
        return 125
    timeout = limit('COPPERLINE_BASH_TIMEOUT_SECONDS', 60)
    max_bytes = limit('COPPERLINE_BASH_MAX_OUTPUT_BYTES', 256*1024)
    record(log, kind='bash_start', pid=os.getpid(), timeout_seconds=timeout, max_output_bytes=max_bytes)
    def consume(data):
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()
        return True
    result = supervise(['/bin/bash', '-c', cmd, *argv[2:]], timeout=timeout, max_bytes=max_bytes, consume=consume)
    record(log, kind='bash', **result)
    if result['reason'] != 'exit':
        print(f"\nCopperline: Bash terminated ({result['reason']}); narrow the command or use targeted tests.", file=sys.stderr)
    return result['exit_code']


def child_main(argv: list[str]) -> int:
    command = argv[1:] if argv[:1] == ['--'] else argv
    if not command:
        raise ValueError('missing subtask command')
    log = Path(os.environ.get('COPPERLINE_EXECUTION_LOG', str(LOG_DIR/'execution-events.jsonl')))
    timeout = limit('COPPERLINE_SUBTASK_TIMEOUT_SECONDS', 180)
    max_bytes = limit('COPPERLINE_SUBTASK_MAX_OUTPUT_BYTES', 128*1024)
    record(log, kind='subtask_start', timeout_seconds=timeout, max_output_bytes=max_bytes)
    def consume(data):
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()
        return True
    result = supervise(command, timeout=timeout, max_bytes=max_bytes, consume=consume)
    record(log, kind='subtask', **result)
    if result['reason'] != 'exit':
        print(f"\nCopperline: subtask terminated ({result['reason']}).", file=sys.stderr)
    return result['exit_code']


class JsonLog:
    """Keep complete final events, discard incremental updates, cap log."""
    def __init__(self, f, budget: int):
        self.f = f
        self.remaining = budget
        self.pending = bytearray()
        self.line_cap = 4*1024*1024

    def _line(self, line: bytes) -> bool:
        if any(marker in line for marker in (b'"message_update"', b'"tool_execution_update"', b'"bash_execution_update"')):
            try:
                if json.loads(line).get('type') in ('message_update', 'tool_execution_update', 'bash_execution_update'):
                    return True
            except (ValueError, AttributeError):
                pass
        if len(line) > self.remaining:
            return False
        self.f.write(line)
        self.f.flush()
        self.remaining -= len(line)
        return True

    def consume(self, data: bytes) -> bool:
        self.pending.extend(data)
        while True:
            i = self.pending.find(b'\n')
            if i < 0:
                return len(self.pending) <= self.line_cap
            if i + 1 > self.line_cap:
                return False
            line = bytes(self.pending[:i+1])
            del self.pending[:i+1]
            if not self._line(line):
                return False

    def finish(self) -> bool:
        return not self.pending or self._line(bytes(self.pending) + b'\n')


def configure() -> int:
    # Dedicated per-container profile; no modification of the benchmark repo.
    root = Path(os.environ['COPPERLINE_REPO_DIR']).resolve()
    profile = Path(os.environ['PI_CODING_AGENT_DIR'])
    profile.mkdir(parents=True, exist_ok=True)
    path = profile / 'settings.json'
    settings = json.loads(path.read_text()) if path.exists() else {}
    wrapper = str(Path(__file__).resolve())
    # Project-level settings can override user settings. Refuse a conflicting
    # shellPath rather than silently launching an unguarded benchmark.
    project = root / '.pi/settings.json'
    if project.is_file():
        project_settings = json.loads(project.read_text())
        if project_settings.get('shellPath') not in (None, wrapper):
            raise RuntimeError('project shellPath conflicts with Copperline execution guard')
    settings['shellPath'] = wrapper
    path.write_text(json.dumps(settings, indent=2) + '\n')
    print(f'copperline-execution-guard: {wrapper}')
    return 0


def pi_main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--log', type=Path, required=True)
    parser.add_argument('--append', action='store_true')
    parser.add_argument('command', nargs=argparse.REMAINDER)
    a = parser.parse_args(argv)
    command = a.command[1:] if a.command[:1] == ['--'] else a.command
    if not command:
        parser.error('missing Pi command')
    a.log.parent.mkdir(parents=True, exist_ok=True)
    events = a.log.parent / 'execution-events.jsonl'
    status = a.log.parent / 'execution-status.json'
    max_log = limit('COPPERLINE_PI_MAX_LOG_BYTES', 32*1024*1024)
    raw_limit = limit('COPPERLINE_PI_MAX_STREAM_BYTES', 64*1024*1024)
    timeout = limit('COPPERLINE_PI_ATTEMPT_TIMEOUT_SECONDS', 1200)
    existing = a.log.stat().st_size if a.append and a.log.exists() else 0
    record(events, kind='pi_start', timeout_seconds=timeout, max_log_bytes=max_log, append=a.append)
    result = {'reason': 'supervisor_error', 'exit_code': 125, 'elapsed_ms': 0, 'output_bytes': 0}
    # Replace an earlier attempt's status before starting the next one.
    tmp = status.with_suffix('.tmp')
    tmp.write_text(json.dumps({'reason': 'running'}) + '\n')
    tmp.replace(status)
    try:
        if existing >= max_log:
            result['reason'] = 'output_limit'
        else:
            with a.log.open('ab' if a.append else 'wb') as f:
                sink = JsonLog(f, max_log-existing)
                result = supervise(command, timeout=timeout, max_bytes=raw_limit, consume=sink.consume)
                if result['reason'] == 'exit' and not sink.finish():
                    result.update(reason='output_limit', exit_code=125)
    finally:
        tmp = status.with_suffix('.tmp')
        tmp.write_text(json.dumps(result) + '\n')
        tmp.replace(status)
        record(events, kind='pi', **result)
        # Do not relay the full JSON stream to Harbor's exec capture buffer.
        print('copperline-pi-execution: ' + json.dumps(result), flush=True)
    return result['exit_code']


if __name__ == '__main__':
    args = sys.argv[1:]
    if args == ['configure']:
        raise SystemExit(configure())
    if args[:1] == ['pi']:
        raise SystemExit(pi_main(args[1:]))
    if args[:1] == ['child']:
        raise SystemExit(child_main(args[1:]))
    raise SystemExit(shell_main(args))
