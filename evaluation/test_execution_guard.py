"""No LLM, network, Docker, or Harbor installation needed for these tests."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from evaluation.execution_host import cleanup_trial_containers, check_disk, trial_projects

GUARD = Path(__file__).resolve().with_name('execution_guard.py')


class GuardTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / 'repo'
        self.root.mkdir()
        (self.root / 'sample.txt').write_text('TaskStore\n')
        self.log = Path(self.tmp.name) / 'execution-events.jsonl'
        self.env = dict(os.environ, COPPERLINE_REPO_DIR=str(self.root),
                        PI_CODING_AGENT_DIR=str(Path(self.tmp.name)/'profile'),
                        COPPERLINE_EXECUTION_LOG=str(self.log),
                        COPPERLINE_BASH_TIMEOUT_SECONDS='1',
                        COPPERLINE_BASH_MAX_OUTPUT_BYTES='4096',
                        COPPERLINE_PI_MAX_LOG_BYTES='8192',
                        COPPERLINE_PI_MAX_STREAM_BYTES='16384',
                        COPPERLINE_PI_ATTEMPT_TIMEOUT_SECONDS='2',
                        COPPERLINE_SUBTASK_MAX_OUTPUT_BYTES='4096',
                        COPPERLINE_SUBTASK_TIMEOUT_SECONDS='1')

    def tearDown(self):
        self.tmp.cleanup()

    def run_guard(self, *args):
        return subprocess.run([sys.executable, str(GUARD), *args], cwd=self.root,
                              env=self.env, capture_output=True, timeout=10)

    def shell(self, command):
        return self.run_guard('-c', command)

    def events(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def test_repo_local_search(self):
        r = self.shell('grep -R TaskStore -n . | head')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn(b'TaskStore', r.stdout)
        self.assertEqual(self.events()[-1]['reason'], 'exit')

    def test_reject_parent_search_before_spawn(self):
        r = self.shell('grep -R "TaskStore" -n .. | head')
        self.assertEqual(r.returncode, 125)
        self.assertEqual(self.events()[-1]['reason'], 'outside_repo_search')

    def test_reject_root_find(self):
        self.assertEqual(self.shell('find / -maxdepth 0').returncode, 125)

    def test_reject_cd_parent_then_search(self):
        self.assertEqual(self.shell('cd .. && grep -R TaskStore .').returncode, 125)

    def test_hanging_command(self):
        start = time.monotonic()
        r = self.shell('sleep 30')
        self.assertEqual(r.returncode, 124)
        self.assertLess(time.monotonic()-start, 5)
        self.assertEqual(self.events()[-1]['reason'], 'timeout')

    def test_closed_stdout_does_not_disable_timeout(self):
        self.assertEqual(self.shell('exec >/dev/null 2>&1; sleep 30').returncode, 124)

    def test_excessive_output_is_killed(self):
        r = self.shell('yes TEST')
        self.assertEqual(r.returncode, 125)
        self.assertLessEqual(len(r.stdout), 4096)
        self.assertEqual(self.events()[-1]['reason'], 'output_limit')

    def test_nested_detached_child_killed_on_timeout(self):
        pidfile = self.root / 'pid'
        r = self.shell('setsid sleep 30 >/dev/null 2>&1 & echo $! > pid; wait')
        self.assertEqual(r.returncode, 124)
        pid = int(pidfile.read_text())
        self.assertFalse(Path(f'/proc/{pid}').exists(), 'detached child survived')

    def test_pi_log_filter_and_success(self):
        code = 'import json; print(json.dumps({"type":"message_update","text":"noise"})); print(json.dumps({"type":"tool_execution_update","text":"noise"})); print(json.dumps({"type":"agent_end"}))'
        path = Path(self.tmp.name)/'pi.txt'
        r = self.run_guard('pi', '--log', str(path), '--', sys.executable, '-c', code)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(path.read_text())['type'], 'agent_end')
        self.assertEqual(json.loads(path.with_name('execution-status.json').read_text())['reason'], 'exit')

    def test_pi_log_cap_across_resumes(self):
        path = Path(self.tmp.name)/'pi.txt'
        code = 'import json; print(json.dumps({"type":"event","text":"a"*5000}))'
        self.assertEqual(self.run_guard('pi','--log',str(path),'--',sys.executable,'-c',code).returncode, 0)
        r = self.run_guard('pi','--log',str(path),'--append','--',sys.executable,'-c',code)
        self.assertEqual(r.returncode, 125)
        self.assertLessEqual(path.stat().st_size, 8192)
        for line in path.read_text().splitlines():
            json.loads(line)
        self.assertEqual(json.loads(path.with_name('execution-status.json').read_text())['reason'], 'output_limit')

    def test_pi_raw_cap_even_when_filtered(self):
        path = Path(self.tmp.name)/'pi.txt'
        code = 'import json; line=json.dumps({"type":"message_update","text":"a"*1000});\nwhile True: print(line,flush=True)'
        r = self.run_guard('pi','--log',str(path),'--',sys.executable,'-c',code)
        self.assertEqual(r.returncode, 125)
        self.assertLessEqual(path.stat().st_size,8192)
        self.assertEqual(json.loads(path.with_name('execution-status.json').read_text())['reason'], 'output_limit')

    def test_pi_attempt_timeout(self):
        path = Path(self.tmp.name)/'pi.txt'
        r = self.run_guard('pi','--log',str(path),'--',sys.executable,'-c','import time; time.sleep(30)')
        self.assertEqual(r.returncode,124)
        self.assertEqual(json.loads(path.with_name('execution-status.json').read_text())['reason'], 'timeout')

    def test_subtask_output_limit(self):
        r = self.run_guard('child', '--', 'yes', 'TEST')
        self.assertEqual(r.returncode, 125)
        self.assertLessEqual(len(r.stdout), 4096)
        self.assertEqual(self.events()[-1]['kind'], 'subtask')
        self.assertEqual(self.events()[-1]['reason'], 'output_limit')

    def test_configure_profile_no_repo_changes(self):
        self.assertEqual(self.run_guard('configure').returncode,0)
        settings = Path(self.env['PI_CODING_AGENT_DIR'])/'settings.json'
        self.assertEqual(json.loads(settings.read_text())['shellPath'],str(GUARD))
        self.assertFalse((self.root/'.pi').exists())


class HostTests(unittest.TestCase):
    def test_scope_cleanup(self):
        with tempfile.TemporaryDirectory() as tmp:
            job = Path(tmp)
            trial = job/'a2aproject__a2a-python-472__PbxVysi'
            trial.mkdir()
            project = 'a2aproject__a2a-python-472__pbxvysi__env-main'
            self.assertEqual(trial_projects(job), {project: trial})
            ps = subprocess.CompletedProcess([],0,stdout=(f'b31f17cf1477\t{project}-1\t{project}\n'
                 '111111111111\tother-project-1\tother-project\n'),stderr='')
            with patch('evaluation.execution_host.subprocess.run',side_effect=[ps,None,None]) as run, \
                 patch('evaluation.execution_host.recover_small_archive'):
                cleanup_trial_containers(job)
                self.assertEqual(run.call_args_list[-1].args[0],['docker','rm','-f','b31f17cf1477'])
                self.assertEqual(len(run.call_args_list),3)

    def test_cleanup_continues_if_recovery_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            job = Path(tmp)
            trial = job/'a2aproject__a2a-python-472__PbxVysi'
            trial.mkdir()
            project = 'a2aproject__a2a-python-472__pbxvysi__env-main'
            ps = subprocess.CompletedProcess([],0,stdout=f'b31f17cf1477\t{project}-1\t{project}\n')
            with patch('evaluation.execution_host.subprocess.run',side_effect=[ps,None,None]) as run, \
                 patch('evaluation.execution_host.recover_small_archive', side_effect=OSError('disk full')):
                cleanup_trial_containers(job)
                self.assertEqual(run.call_args_list[-1].args[0], ['docker','rm','-f','b31f17cf1477'])

    def test_low_disk_rejected(self):
        with patch('evaluation.execution_host.subprocess.run', return_value=subprocess.CompletedProcess([],0,stdout='/var/lib/docker\n')):
            with patch('evaluation.execution_host.shutil.disk_usage',return_value=type('Usage',(),{'free':1024})()):
                with self.assertRaisesRegex(RuntimeError,'Insufficient disk'):
                    check_disk(Path('/tmp'),{})


if __name__ == '__main__':
    unittest.main()
