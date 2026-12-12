"""Harbor custom agent: Pi 1.8.0 (@earendil-works) with optional Copperline router.

Use with:
  harbor run -a evaluation.harbor_pi_agent:CopperlinePi ...

Kwargs (--ak):
  version=1.8.0                 pin npm package version (default 1.8.0)
  load_extension=true|false     upload + load Copperline for Best (default false)
  extension_root=<host path>    repo root containing src/ and config/ (default: parent of evaluation/)
  copperline_engine=rules|weighted
  routing=on|off                COPPERLINE_ROUTING (default off when load_extension false)
  runtime_bundle=<host path>    optional tar.gz of prepared ~/.nvm + global Pi (skips nvm network install)
  repo_dir=<container path>     optional explicit benchmark repo (validated before use)
"""

from __future__ import annotations

import json
import os
import re
import shlex
from pathlib import Path
from typing import Any, override

from harbor.agents.installed.base import with_prompt_template
from harbor.agents.installed.node_install import DEFAULT_NODE_MAJOR, NVM_VERSION
from harbor.agents.installed.pi import Pi
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

PI_PACKAGE = "@earendil-works/pi-coding-agent"
DEFAULT_PI_VERSION = "1.8.0"
REMOTE_ROOT = "/opt/copperline"
REMOTE_BUNDLE = "/tmp/copperline-runtime-bundle.tar.gz"
DEFAULT_BUNDLE_REL = Path("evaluation/bundles") / f"node{DEFAULT_NODE_MAJOR}-pi-{DEFAULT_PI_VERSION}.tar.gz"
WORKDIR_MARKER = "/logs/agent/copperline-workdir.json"
EXECUTION_GUARD = "/tmp/copperline-execution-guard.py"
GUARD_PROFILE = "/tmp/copperline-pi-agent"
# Common SWE-rebench / Harbor layouts — probed and validated, never assumed alone.
_REPO_CANDIDATES = ("/testbed", "/repo", "/workspace", "/home/user/repo")


def _nvm_shell_prefix() -> str:
    """Initialize NVM in a fresh agent shell so node/npm/pi are on PATH.

    Each ``exec_as_agent`` starts an independent non-login shell; NVM from a prior
    call is not inherited. Always source nvm.sh before node/npm/pi.
    """
    return (
        'export NVM_DIR="$HOME/.nvm"; '
        '[ -s "$NVM_DIR/nvm.sh" ] || { echo "Error: NVM not installed at $NVM_DIR" >&2; exit 1; }; '
        '. "$NVM_DIR/nvm.sh"; '
        "nvm use default >/dev/null 2>&1 || nvm use node >/dev/null 2>&1 || true; "
    )


def _with_nvm(command: str) -> str:
    """Wrap a shell command so it runs after NVM is loaded."""
    return f"set -euo pipefail; {_nvm_shell_prefix()}{command}"


def _stage(msg: str) -> str:
    """Shell fragment that prints a clear installation-stage marker."""
    return f'echo "copperline-install-stage: {msg}"'


class CopperlinePi(Pi):
    """Pi agent pinned to Earendil 1.8.0; Best loads the Copperline extension."""

    def __init__(self, logs_dir: Path, *args: Any, **kwargs: Any):
        self._load_extension = _as_bool(kwargs.pop("load_extension", False))
        self._extension_root = Path(
            kwargs.pop("extension_root", Path(__file__).resolve().parents[1])
        )
        self._copperline_engine = str(kwargs.pop("copperline_engine", "rules"))
        routing_default = "on" if self._load_extension else "off"
        self._routing = str(kwargs.pop("routing", routing_default))
        bundle_kw = kwargs.pop("runtime_bundle", None)
        self._runtime_bundle = _resolve_runtime_bundle(
            bundle_kw, extension_root=self._extension_root
        )
        repo_kw = kwargs.pop("repo_dir", None)
        self._repo_dir_hint = (
            str(repo_kw).strip() if repo_kw not in (None, "") else None
        )
        if "version" not in kwargs or kwargs.get("version") in (None, ""):
            kwargs["version"] = DEFAULT_PI_VERSION
        super().__init__(logs_dir, *args, **kwargs)

    @override
    def get_version_command(self) -> str | None:
        return f"{_nvm_shell_prefix()}pi --version"

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        version = self._version or DEFAULT_PI_VERSION

        await self.exec_as_agent(
            environment,
            command=f"set -euo pipefail; {_stage('begin')}; {_stage(f'pi_pin={PI_PACKAGE}@{version}')}",
        )

        # 1) Prefer a host-prepared Node+Pi bundle (no apt, no nvm network).
        if self._runtime_bundle is not None:
            await self._install_from_bundle(environment, version)
        else:
            await self.exec_as_agent(
                environment,
                command=(
                    "set -euo pipefail; "
                    f"{_stage('no_runtime_bundle')}; "
                    f"{_stage(f'expected_bundle_hint={DEFAULT_BUNDLE_REL.as_posix()} or --ak runtime_bundle=...')}"
                ),
            )
            # 2) Ensure a fetch tool exists without unconditional apt-get.
            await self._ensure_fetch_tool(environment)
            # 3) Install nvm + Node + pinned Pi (uses curl or wget).
            await self.exec_as_agent(
                environment,
                command=_install_nvm_node_pi_command(version),
            )

        # 4) Verify in a fresh shell (NVM must be re-sourced).
        await self.exec_as_agent(
            environment,
            command=_with_nvm(
                f"{_stage('verify')}; {_verify_pi_global_install_command(version)}"
            ),
        )

        # Install the same execution guard for pinned A/B and routed Best.
        await environment.upload_file(
            self._extension_root / "evaluation/execution_guard.py", EXECUTION_GUARD
        )
        await self.exec_as_root(
            environment,
            command=f"chmod 755 {shlex.quote(EXECUTION_GUARD)} && command -v python3",
        )

        if self._load_extension:
            await self._install_extension(environment)

        await self.exec_as_agent(
            environment,
            command=f"set -euo pipefail; {_stage('complete')}",
        )

    async def _install_from_bundle(
        self, environment: BaseEnvironment, version: str
    ) -> None:
        assert self._runtime_bundle is not None
        await self.exec_as_agent(
            environment,
            command=(
                "set -euo pipefail; "
                f"{_stage('bundle_upload_begin')} "
                f"bundle={shlex.quote(str(self._runtime_bundle.name))}"
            ),
        )
        await environment.upload_file(self._runtime_bundle, REMOTE_BUNDLE)
        remote = shlex.quote(REMOTE_BUNDLE)
        await self.exec_as_agent(
            environment,
            command=(
                "set -euo pipefail; "
                f"{_stage('bundle_extract')}; "
                f'test -f {remote} || {{ echo "Error: bundle missing at {REMOTE_BUNDLE}" >&2; exit 1; }}; '
                # Bundle layout: tarball of $HOME/.nvm (and optionally global npm prefix under it).
                f"tar -xzf {remote} -C \"$HOME\"; "
                f"{_nvm_shell_prefix()}"
                "command -v node && node -v; "
                "command -v npm && npm -v; "
                # If pi is missing from the bundle, install the pinned package from npm
                # using the already-local Node (still avoids apt / nvm bootstrap).
                "if ! command -v pi >/dev/null; then "
                f"  {_stage('bundle_missing_pi_installing')}; "
                f"  npm install -g {shlex.quote(f'{PI_PACKAGE}@{version}')}; "
                "fi; "
                "command -v pi && pi --version; "
                f"{_stage('bundle_ready')}"
            ),
        )

    async def _ensure_fetch_tool(self, environment: BaseEnvironment) -> None:
        """Ensure curl or wget exists. Skip apt entirely when either is present.

        Uses a single root command that probes first and only runs bounded
        ``apt-get`` when both tools are missing (avoids the 360s update hang).
        """
        await self.exec_as_root(
            environment,
            command=_ensure_curl_root_command(),
            env={"DEBIAN_FRONTEND": "noninteractive"},
        )

    async def _install_extension(self, environment: BaseEnvironment) -> None:
        root = self._extension_root
        src = root / "src"
        config = root / "config"
        pkg = root / "package.json"
        if not src.is_dir() or not config.is_dir():
            raise FileNotFoundError(
                f"Copperline extension_root missing src/ or config/: {root}"
            )

        await self.exec_as_agent(
            environment,
            command=f"set -euo pipefail; {_stage('extension_upload')}",
        )
        await environment.upload_dir(src, f"{REMOTE_ROOT}/src")
        await environment.upload_dir(config, f"{REMOTE_ROOT}/config")
        if pkg.is_file():
            await environment.upload_file(pkg, f"{REMOTE_ROOT}/package.json")

        await self.exec_as_agent(
            environment,
            command=_with_nvm(
                f"{_stage('extension_npm_deps')}; "
                f"cd {shlex.quote(REMOTE_ROOT)} && "
                "npm install --omit=dev --ignore-scripts "
                "yaml@2.7.0 zod@3.24.2"
            ),
        )
        marker = {
            "extension": f"{REMOTE_ROOT}/src/extension/index.ts",
            "compatibility": f"{REMOTE_ROOT}/src/compatibility/gemini.ts",
            "config": f"{REMOTE_ROOT}/config",
            "engine": self._copperline_engine,
            "routing": self._routing,
            "pi_package": PI_PACKAGE,
            "pi_version": self._version or DEFAULT_PI_VERSION,
            "runtime_bundle": str(self._runtime_bundle) if self._runtime_bundle else None,
        }
        await self.exec_as_agent(
            environment,
            command=(
                "set -euo pipefail; "
                f"{_stage('extension_marker')}; "
                f"mkdir -p /logs/agent && cat > /logs/agent/copperline-loaded.json <<'EOF'\n"
                f"{json.dumps(marker, indent=2)}\nEOF\n"
                f"test -f {REMOTE_ROOT}/src/extension/index.ts && "
                f"test -f {REMOTE_ROOT}/src/compatibility/gemini.ts && "
                f"echo copperline-extension-present"
            ),
        )

    def _provider_env(self) -> dict[str, str]:
        keys = [
            "GEMINI_API_KEY",
            "GOOGLE_API_KEY",
            "GOOGLE_GENERATIVE_AI_API_KEY",
            "GROQ_API_KEY",
        ]
        if self._load_extension or (self.model_name or "").startswith("openrouter/"):
            keys.append("OPENROUTER_API_KEY")
        env: dict[str, str] = {}
        for key in keys:
            val = os.environ.get(key)
            if val:
                env[key] = val
        env["COPPERLINE_ROUTING"] = self._routing
        env["COPPERLINE_CONFIG_DIR"] = f"{REMOTE_ROOT}/config"
        env["COPPERLINE_TRACES_DIR"] = "/logs/agent/copperline-traces"
        env["COPPERLINE_EXTENSION"] = f"{REMOTE_ROOT}/src/extension/index.ts"
        if self._load_extension:
            env["COPPERLINE_ENGINE"] = self._copperline_engine
        return env

    @override
    @with_prompt_template
    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        if not self.model_name or "/" not in self.model_name:
            raise ValueError("Model name must be in the format provider/model_name")

        provider, model_id = self.model_name.split("/", 1)
        env = self._provider_env()

        if provider == "google":
            for k in ("GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"):
                if os.environ.get(k):
                    env[k] = os.environ[k]
        elif provider == "groq" and os.environ.get("GROQ_API_KEY"):
            env["GROQ_API_KEY"] = os.environ["GROQ_API_KEY"]
        elif provider == "copperline":
            pass

        model_args = f"--provider {shlex.quote(provider)} --model {shlex.quote(model_id)} "
        cli_flags = self.build_cli_flags()
        if cli_flags:
            cli_flags += " "

        ext_args = ""
        if self._load_extension:
            ext = f"{REMOTE_ROOT}/src/extension/index.ts"
            ext_args = f"-e {shlex.quote(ext)} "
            await self.exec_as_agent(
                environment,
                command=(
                    "set -euo pipefail; "
                    f"mkdir -p /logs/agent/copperline-traces && test -f {shlex.quote(ext)}"
                ),
            )

        # SWE-rebench images put the project under /testbed (WORKDIR is often `/`).
        # Discover + validate before launching Pi so recursive listings stay in-repo.
        workdir = await self._resolve_repo_workdir(environment)
        env["COPPERLINE_REPO_DIR"] = workdir
        env["PI_CODING_AGENT_DIR"] = GUARD_PROFILE
        env["COPPERLINE_EXECUTION_LOG"] = "/logs/agent/execution-events.jsonl"
        env["COPPERLINE_EXECUTION_GUARD"] = EXECUTION_GUARD
        for key in (
            "COPPERLINE_BASH_TIMEOUT_SECONDS", "COPPERLINE_BASH_MAX_OUTPUT_BYTES",
            "COPPERLINE_PI_MAX_LOG_BYTES", "COPPERLINE_PI_MAX_STREAM_BYTES",
            "COPPERLINE_PI_ATTEMPT_TIMEOUT_SECONDS",
            "COPPERLINE_SUBTASK_TIMEOUT_SECONDS", "COPPERLINE_SUBTASK_MAX_OUTPUT_BYTES",
        ):
            if key in os.environ:
                env[key] = os.environ[key]
        await self.exec_as_agent(
            environment,
            command=f"python3 {shlex.quote(EXECUTION_GUARD)} configure",
            env=env,
            cwd=workdir,
        )

        # Steer the agent into the validated repo. Mean reward stays 0 if Pi
        # never edits the project (e.g. ls -R from / + provider 413 abort).
        guided = _guide_instruction(instruction, workdir=workdir)
        max_resumes = _provider_resume_limit()
        # The supervisor caps the cumulative log, including resumed attempts.

        for attempt in range(max_resumes + 1):
            use_continue = bool(self._resume) or attempt > 0
            attempt_resume = "--continue " if use_continue else ""
            if attempt == 0:
                prompt = guided
            else:
                prompt = (
                    "A provider HTTP error interrupted the previous attempt. "
                    "Continue fixing the repository in the current working directory. "
                    "Do not re-list the whole filesystem; apply the necessary code changes "
                    "and verify with targeted tests if possible."
                )
            prompt_q = shlex.quote(prompt)
            append_flag = "--append " if use_continue else ""
            stage = f"pi_run_attempt_{attempt}"
            try:
                await self.exec_as_agent(
                    environment,
                    command=_with_nvm(
                        f"{_stage(stage)}; "
                        "command -v pi >/dev/null || { echo 'Error: pi not on PATH after nvm' >&2; exit 1; }; "
                        f'echo "copperline-run-cwd: $(pwd -P)"; '
                        f"python3 {shlex.quote(EXECUTION_GUARD)} pi "
                        f"--log /logs/agent/{self._OUTPUT_FILENAME} {append_flag}-- "
                        "pi --print --mode json --session-dir /logs/agent/pi/sessions "
                        f"{attempt_resume}"
                        f"{ext_args}"
                        f"{model_args}"
                        f"{cli_flags}"
                        f"{prompt_q}"
                    ),
                    env=env,
                    cwd=workdir,
                )
            except Exception as exc:  # noqa: BLE001 — Pi may exit non-zero on provider errors
                if attempt >= max_resumes:
                    raise
                decision = await self._provider_resume_decision(environment)
                if not decision.resume:
                    raise
                await self._sleep_provider_backoff(environment, decision.backoff_ms, attempt)
                await self.exec_as_agent(
                    environment,
                    command=(
                        "set -euo pipefail; "
                        f"{_stage(f'provider_resume_after_exec_error_{attempt}')}; "
                        f"echo copperline-provider-resume: {shlex.quote(type(exc).__name__)}"
                    ),
                )
                continue

            if attempt >= max_resumes:
                break
            decision = await self._provider_resume_decision(environment)
            if not decision.resume:
                break
            await self._sleep_provider_backoff(environment, decision.backoff_ms, attempt)
            await self.exec_as_agent(
                environment,
                command=(
                    "set -euo pipefail; "
                    f"{_stage(f'provider_resume_scheduled_{attempt}')}"
                ),
            )

    async def _resolve_repo_workdir(self, environment: BaseEnvironment) -> str:
        """Locate the benchmark repository inside the container (validated)."""
        result = await self.exec_as_agent(
            environment,
            command=_discover_repo_workdir_command(
                explicit=self._repo_dir_hint or os.environ.get("COPPERLINE_REPO_DIR")
            ),
        )
        stdout = result.stdout or ""
        match = re.search(r"^copperline-workdir:(.+)$", stdout, re.MULTILINE)
        if not match:
            raise RuntimeError(
                "Failed to discover benchmark repository workdir; "
                f"stdout={stdout!r} stderr={(result.stderr or '')!r}"
            )
        workdir = match.group(1).strip()
        if not workdir.startswith("/") or workdir == "/":
            raise RuntimeError(f"Refusing invalid benchmark workdir: {workdir!r}")
        return workdir

    async def _provider_resume_decision(
        self, environment: BaseEnvironment
    ) -> "_ResumeDecision":
        """Decide whether to --continue after a provider failure (and how long to wait)."""
        if not self._load_extension or self._routing != "on":
            return _ResumeDecision(resume=False, backoff_ms=0)
        result = await self.exec_as_agent(
            environment,
            command=_provider_error_resume_probe_command(),
        )
        stdout = (result.stdout or "").strip()
        resume = "copperline-resume:yes" in stdout
        backoff_ms = 0
        m = re.search(r"^copperline-backoff-ms:(\d+)\s*$", stdout, re.MULTILINE)
        if m:
            backoff_ms = int(m.group(1))
        return _ResumeDecision(resume=resume, backoff_ms=backoff_ms)

    async def _sleep_provider_backoff(
        self, environment: BaseEnvironment, backoff_ms: int, attempt: int
    ) -> None:
        # Cap host-side waits so a bad Retry-After cannot hang the Harbor trial.
        wait_ms = max(0, min(backoff_ms, 30_000))
        if wait_ms <= 0:
            return
        sec = wait_ms / 1000.0
        await self.exec_as_agent(
            environment,
            command=(
                "set -euo pipefail; "
                f"{_stage(f'provider_backoff_sleep_{attempt}')}; "
                f"echo copperline-backoff-sleep-sec:{sec}; "
                f"sleep {sec}"
            ),
        )


def _guide_instruction(instruction: str, *, workdir: str) -> str:
    """Prepend repo-local operating constraints without altering the bug statement."""
    return (
        f"Working directory: {workdir}. Stay inside this repository.\n"
        "Do not recursively list the filesystem root or the whole machine "
        "(avoid `ls -R /`, `grep -R PATTERN ..`, and `find /`). "
        "Use targeted searches and file reads.\n"
        "Implement the required code fix in this repository; the verifier runs the project tests.\n\n"
        f"{instruction}"
    )


def _provider_resume_limit() -> int:
    raw = os.environ.get("COPPERLINE_PROVIDER_RESUMES", "3")
    try:
        return max(0, min(5, int(raw)))
    except ValueError:
        return 3


class _ResumeDecision:
    __slots__ = ("resume", "backoff_ms")

    def __init__(self, *, resume: bool, backoff_ms: int) -> None:
        self.resume = resume
        self.backoff_ms = backoff_ms


def _provider_error_resume_probe_command() -> str:
    """Inspect traces + durable state; print resume yes/no and backoff ms."""
    py = (
        "import json,glob,os,time\n"
        "DIR='/logs/agent/copperline-traces'\n"
        "status_path='/logs/agent/execution-status.json'\n"
        "if not os.path.isfile(status_path) or json.load(open(status_path)).get('reason')!='exit':\n"
        "  print('copperline-resume:no'); print('copperline-backoff-ms:0'); raise SystemExit(0)\n"
        "files=sorted(glob.glob(DIR+'/*.jsonl'), key=os.path.getmtime)\n"
        "if not files:\n"
        "  print('copperline-resume:no'); print('copperline-backoff-ms:0'); raise SystemExit(0)\n"
        "last=None\n"
        "for line in open(files[-1]):\n"
        "  line=line.strip()\n"
        "  if line: last=json.loads(line)\n"
        "if not last:\n"
        "  print('copperline-resume:no'); print('copperline-backoff-ms:0'); raise SystemExit(0)\n"
        "errors=[str(e) for e in (last.get('errors') or [])]\n"
        "joined=' '.join(errors)\n"
        "ok=last.get('outcome')=='provider_error' or any(\n"
        "  e.startswith('provider_http_') or 'provider_capacity_blocked' in e\n"
        "  or 'provider_retries_exhausted' in e or 'provider_quota_exhausted' in e for e in errors)\n"
        "states=sorted(glob.glob(DIR+'/*.state.json'), key=os.path.getmtime)\n"
        "unavailable=set(); backoff_ms=0; now=int(time.time()*1000)\n"
        "if states:\n"
        "  st=json.load(open(states[-1]))\n"
        "  unavailable=set(st.get('unavailable_models') or [])\n"
        "  unavailable |= set(st.get('provider_quota_exhausted') or [])\n"
        "  for _m, until in (st.get('provider_backoff_until_ms') or {}).items():\n"
        "    try: backoff_ms=max(backoff_ms, int(until)-now)\n"
        "    except Exception: pass\n"
        "# Resume so exhausted models can fall back; stop only when nothing remains.\n"
        "pool=[]\n"
        "mp='/opt/copperline/config/models.json'\n"
        "if os.path.isfile(mp):\n"
        "  mj=json.load(open(mp))\n"
        "  for slot in (mj.get('pool') or {}).values():\n"
        "    ref=slot.get('ref') if isinstance(slot,dict) else None\n"
        "    if ref: pool.append(ref)\n"
        "if not pool: print('copperline-resume:no'); print('copperline-backoff-ms:0'); raise SystemExit(0)\n"
        "all_blocked=bool(pool) and all(m in unavailable for m in pool)\n"
        "fail_closed=('no_authorized_model' in joined) or ('fail_closed' in joined) or all_blocked\n"
        "print('copperline-resume:yes' if ok and not fail_closed else 'copperline-resume:no')\n"
        "print('copperline-backoff-ms:'+str(max(0,min(backoff_ms,30000))))\n"
    )
    return f"python3 -c {shlex.quote(py)}"


def _discover_repo_workdir_command(*, explicit: str | None) -> str:
    """Shell: probe candidates, require a project-root marker, print copperline-workdir:PATH."""
    # Build an ordered candidate list in the remote shell (explicit first).
    explicit_q = shlex.quote(explicit) if explicit else '""'
    candidates_q = " ".join(shlex.quote(c) for c in _REPO_CANDIDATES)
    return (
        "set -euo pipefail; "
        f"{_stage('discover_repo_begin')}; "
        "mkdir -p /logs/agent; "
        f"EXPLICIT={explicit_q}; "
        'CANDS=(); '
        '[ -n "$EXPLICIT" ] && CANDS+=("$EXPLICIT"); '
        '[ -n "${COPPERLINE_REPO_DIR:-}" ] && CANDS+=("$COPPERLINE_REPO_DIR"); '
        '[ -n "${REPO_ROOT:-}" ] && CANDS+=("$REPO_ROOT"); '
        f"for c in {candidates_q}; do CANDS+=(\"$c\"); done; "
        'PWD_NOW=$(pwd -P 2>/dev/null || pwd); '
        'if [ "$PWD_NOW" != "/" ]; then CANDS+=("$PWD_NOW"); fi; '
        'PICK=""; '
        'for d in "${CANDS[@]}"; do '
        '  [ -n "$d" ] || continue; '
        '  [ -d "$d" ] || continue; '
        '  case "$d" in /|/usr|/var|/etc|/bin|/lib|/sbin|/proc|/sys|/dev|/tmp|/logs|/opt|/root) continue ;; esac; '
        '  if [ -d "$d/.git" ] || [ -f "$d/.git" ] '
        '     || [ -f "$d/pyproject.toml" ] || [ -f "$d/setup.py" ] '
        '     || [ -f "$d/package.json" ] || [ -f "$d/Cargo.toml" ] '
        '     || [ -f "$d/Makefile" ]; then '
        '    PICK=$(cd "$d" && pwd -P); '
        '    break; '
        '  fi; '
        "done; "
        'if [ -z "$PICK" ]; then '
        '  echo "Error: could not locate benchmark repository workdir" >&2; '
        '  echo "copperline-workdir-candidates: ${CANDS[*]}" >&2; '
        "  exit 1; "
        "fi; "
        'echo "copperline-workdir:$PICK"; '
        f"printf '%s\\n' \"{{\\\"workdir\\\":\\\"$PICK\\\",\\\"validated\\\":true}}\" > {shlex.quote(WORKDIR_MARKER)}; "
        f"{_stage('discover_repo_done')}"
    )


def _resolve_runtime_bundle(
    bundle_kw: Any, *, extension_root: Path
) -> Path | None:
    """Locate an optional host-side Node+Pi tarball for trial reuse."""
    candidates: list[Path] = []
    if bundle_kw:
        candidates.append(Path(str(bundle_kw)).expanduser())
    env_path = os.environ.get("COPPERLINE_RUNTIME_BUNDLE")
    if env_path:
        candidates.append(Path(env_path).expanduser())
    candidates.append(extension_root / DEFAULT_BUNDLE_REL)
    for path in candidates:
        if path.is_file():
            return path.resolve()
    return None


def _ensure_curl_root_command() -> str:
    """Root shell: skip apt if curl/wget exist; otherwise apt-get with short timeouts."""
    return (
        "set -euo pipefail; "
        f"{_stage('root_fetch_tool')}; "
        "if command -v curl >/dev/null; then "
        "  echo copperline-fetch-tool curl; "
        f"  {_stage('apt_skipped_curl_present')}; "
        "  exit 0; "
        "fi; "
        "if command -v wget >/dev/null; then "
        "  echo copperline-fetch-tool wget; "
        f"  {_stage('apt_skipped_wget_present')}; "
        "  exit 0; "
        "fi; "
        "if ! command -v apt-get >/dev/null; then "
        '  echo "Error: curl/wget missing and apt-get unavailable" >&2; '
        "  exit 1; "
        "fi; "
        f"{_stage('apt_install_curl_begin')}; "
        # Bound network waits — do not hang the 360s AgentSetupTimeout.
        "apt-get "
        "-o Acquire::http::Timeout=20 "
        "-o Acquire::https::Timeout=20 "
        "-o Acquire::Retries=2 "
        "-o Acquire::http::Pipeline-Depth=0 "
        "update -qq && "
        "apt-get "
        "-o Acquire::http::Timeout=20 "
        "-o Acquire::https::Timeout=20 "
        "-o Acquire::Retries=2 "
        "install -y --no-install-recommends curl && "
        "command -v curl && "
        f"{_stage('apt_install_curl_done')}"
    )


def _install_nvm_node_pi_command(version: str) -> str:
    """Install nvm via curl *or* wget, then Node + pinned Pi. No apt here."""
    nvm_url = f"https://raw.githubusercontent.com/nvm-sh/nvm/{NVM_VERSION}/install.sh"
    return (
        "set -euo pipefail; "
        f"{_stage('nvm_node_pi_begin')}; "
        # Reuse existing nvm/node if already present from a prior trial layer.
        'if [ -s "$HOME/.nvm/nvm.sh" ]; then '
        f"  {_stage('nvm_already_present')}; "
        '  export NVM_DIR="$HOME/.nvm"; . "$NVM_DIR/nvm.sh"; '
        "else "
        f"  {_stage('nvm_bootstrap')}; "
        "  if command -v curl >/dev/null; then "
        f"    curl -fsSL --connect-timeout 20 --max-time 120 {shlex.quote(nvm_url)} | bash; "
        "  elif command -v wget >/dev/null; then "
        f"    wget -qO- --timeout=20 --tries=2 {shlex.quote(nvm_url)} | bash; "
        "  else "
        '    echo "Error: need curl or wget to install nvm" >&2; exit 1; '
        "  fi; "
        '  export NVM_DIR="$HOME/.nvm"; . "$NVM_DIR/nvm.sh"; '
        "fi; "
        "command -v nvm >/dev/null || { echo 'Error: NVM failed to load' >&2; exit 1; }; "
        f"{_stage(f'nvm_install_node_{DEFAULT_NODE_MAJOR}')}; "
        f"nvm install {DEFAULT_NODE_MAJOR}; "
        "npm -v; "
        f"{_stage(f'npm_install_pi_{version}')}; "
        f"npm install -g {shlex.quote(f'{PI_PACKAGE}@{version}')}; "
        "command -v node && node -v; "
        "command -v npm && npm -v; "
        "command -v pi && pi --version; "
        f"{_stage('nvm_node_pi_done')}"
    )


def _verify_pi_global_install_command(expected_version: str) -> str:
    """Prove node/npm/pi and the pinned global package via ``npm root -g``."""
    node_script = (
        "const fs=require('fs');"
        "const path=require('path');"
        "const root=process.argv[1];"
        f"const pkg=path.join(root,{json.dumps(PI_PACKAGE)},'package.json');"
        "if(!fs.existsSync(pkg)){"
        " console.error('copperline-pi-package-missing', pkg);"
        " process.exit(1);"
        "}"
        "const p=JSON.parse(fs.readFileSync(pkg,'utf8'));"
        "console.log('copperline-pi-package', p.name, p.version);"
        f"if(p.version!=={json.dumps(expected_version)}){{"
        " console.error('copperline-pi-version-mismatch', p.version);"
        " process.exit(1);"
        "}"
    )
    return (
        "command -v node >/dev/null || { echo 'Error: node not on PATH after nvm' >&2; exit 1; }; "
        "command -v npm >/dev/null || { echo 'Error: npm not on PATH after nvm' >&2; exit 1; }; "
        "command -v pi >/dev/null || { echo 'Error: pi not on PATH after nvm' >&2; exit 1; }; "
        'echo "copperline-node $(node -v)"; '
        'echo "copperline-npm $(npm -v)"; '
        'echo "copperline-pi $(pi --version)"; '
        "GROOT=$(npm root -g); "
        'echo "copperline-npm-root-g $GROOT"; '
        f"node -e {shlex.quote(node_script)} \"$GROOT\""
    )


def _as_bool(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() in {"1", "true", "yes", "on"}
