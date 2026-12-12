"""Integration probe for installed Pi 1.8.0, using RPC Bash (no LLM calls).

Run in the existing development Docker image with --network none.
This confirms that Pi actually honors the configured shellPath.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import selectors
import subprocess
import sys
import tempfile
import time

GUARD = Path(__file__).resolve().with_name('execution_guard.py')


def main() -> None:
    version = subprocess.check_output(['pi', '--version'], text=True, timeout=15).strip()
    if version != '1.8.0':
        raise RuntimeError(f'Expected Pi 1.8.0, got {version!r}')
    with tempfile.TemporaryDirectory(prefix='copperline-pi-guard-') as tmp:
        base = Path(tmp)
        repo = base/'repo'
        repo.mkdir()
        log = base/'execution-events.jsonl'
        env = dict(os.environ, COPPERLINE_REPO_DIR=str(repo),
                   PI_CODING_AGENT_DIR=str(base/'profile'),
                   COPPERLINE_EXECUTION_LOG=str(log),
                   COPPERLINE_BASH_TIMEOUT_SECONDS='1',
                   COPPERLINE_BASH_MAX_OUTPUT_BYTES='4096',
                   PI_OFFLINE='1', PI_TELEMETRY='0', PI_SKIP_VERSION_CHECK='1')
        subprocess.run([sys.executable, str(GUARD), 'configure'], cwd=repo, env=env, check=True, timeout=10)
        p = subprocess.Popen(['pi','--mode','rpc','--no-session'], cwd=repo, env=env,
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        try:
            assert p.stdin and p.stdout
            pending = bytearray()
            def request(rid, command):
                p.stdin.write((json.dumps({'id':rid,'type':'bash','command':command})+'\n').encode())
                p.stdin.flush()
                deadline = time.monotonic()+25
                with selectors.DefaultSelector() as sel:
                    sel.register(p.stdout, selectors.EVENT_READ)
                    while time.monotonic()<deadline:
                        while b'\n' in pending:
                            line, _, rest = pending.partition(b'\n')
                            pending[:] = rest
                            try:
                                row = json.loads(line)
                            except ValueError:
                                print('Pi:', line.decode(errors='replace')[:300])
                                continue
                            if isinstance(row, dict) and row.get('type')=='response' and row.get('id')==rid:
                                return row
                        if not sel.select(max(0,deadline-time.monotonic())):
                            break
                        data = os.read(p.stdout.fileno(), 16384)
                        if not data:
                            break
                        pending.extend(data)
                        if len(pending)>256*1024:
                            raise RuntimeError('Unexpected large RPC response')
                raise RuntimeError(f'No RPC response for {rid}; Pi exit={p.poll()}')
            for rid, cmd, expected in (
                ('safe','printf copperline-safe-probe','exit'),
                # Harmless even if shellPath is ignored: no recursive traversal.
                ('blocked','find / -maxdepth 0','outside_repo_search'),
                ('timeout','sleep 10','timeout'),
            ):
                response = request(rid,cmd)
                if response.get('success') is not True:
                    raise RuntimeError(f'RPC failed: {response}')
                if not log.exists():
                    raise RuntimeError('Pi ignored shellPath: guard log was not created')
                rows = [json.loads(line) for line in log.read_text().splitlines()]
                if rows[-1].get('kind')!='bash' or rows[-1].get('reason')!=expected:
                    raise RuntimeError(f'{rid}: expected {expected}; observed {rows[-1]}')
                print(f'PASS Pi RPC {rid}: {expected}', flush=True)
        finally:
            if p.stdin:
                p.stdin.close()
            try:
                p.wait(timeout=3)
            except subprocess.TimeoutExpired:
                p.terminate()
                try:
                    p.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    p.kill()
                    p.wait(timeout=3)
            if p.stdout:
                p.stdout.close()
    print('PASS Pi 1.8.0 uses the bounded shell (no inference requests)')


if __name__=='__main__':
    main()
