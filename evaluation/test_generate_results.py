import json
import tempfile
import unittest
from pathlib import Path
from evaluation import generate_results as g

class ReportingTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
    def row(self, id='a', latency=10):
        return {'decision_id': id, 'ts': '2026-12-12T00:00:00Z', 'authorized': {'model':'groq/openai/gpt-oss-20b','switched':False}, 'actual_provider':'groq','actual_model':'openai/gpt-oss-20b', 'actual_usage':{'raw':{'input':100,'cacheRead':50,'cacheWrite':0,'output':20}}, 'latency_ms':latency}
    def trial(self, job, task, reward, start='2026-12-12T00:00:00Z'):
        p = self.root/job/(task+'__trial'); p.mkdir(parents=True)
        (p/'result.json').write_text(json.dumps({'trial_name':p.name,'task_name':'swe-rebench/'+task,'started_at':start,'finished_at':'2026-12-12T00:01:00Z','verifier_result':{'rewards':{'reward':reward}}}))
        d=p/'agent/copperline-traces';d.mkdir(parents=True);(d/'local.jsonl').write_text(json.dumps(self.row())+'\n');return p
    def test_duplicate_artifact(self):
        p=self.root/'trial';
        for sub in ('agent','artifacts/logs/agent'):
            d=p/sub/'copperline-traces';d.mkdir(parents=True);(d/'local.jsonl').write_text(json.dumps(self.row())+'\n')
        self.assertEqual(len(g.collect_traces(p)),1)
    def test_raw_pi_cost(self):
        u=g.usage_from_traces([self.row()]);self.assertEqual(u['uncached_input_tokens'],100);self.assertAlmostEqual(u['estimated_cost_usd'],(100*.17+50*.09+20*.36)/1e6)
    def test_unknown_usage(self):
        r=self.row();r['actual_usage']=None;u=g.usage_from_traces([self.row(),r]);self.assertIsNone(u['estimated_cost_usd']);self.assertIsNone(u['uncached_input_tokens'])
    def test_quota(self):
        self.assertEqual(g.classify_failure({'verifier_result':{'rewards':{'reward':0}}},[{'outcome':'provider_error','errors':['provider_http_429']}]),'quota_limited')
    def test_official_coverage_and_cost(self):
        a,b=sorted(g.read_ids('HELDOUT.md'))[:2];self.trial('heldout-a',a,1);self.trial('heldout-a',b,0);self.trial('heldout-a','a2aproject__a2a-python-472',1);self.trial('after-fix',b,1);s=g.summarize_config(self.root,'Best');self.assertEqual(s['n_trials'],2);self.assertEqual(s['passed'],1);self.assertEqual(len(s['missing_tasks']),3);self.assertAlmostEqual(s['cost_per_pass_usd'],2*g.usage_from_traces([self.row()])['estimated_cost_usd'])
    def test_pinned(self):
        d=self.root/'agent';d.mkdir();(d/'pi.txt').write_text(json.dumps({'type':'message_end','message':{'role':'assistant','provider':'groq','model':'openai/gpt-oss-20b','usage':{'input':100,'cacheRead':50,'cacheWrite':0,'output':20}}})+'\n');self.assertEqual(g.usage_from_traces(g.pinned_rows(self.root))['uncached_input_tokens'],100)
    def test_missing_rewards(self):
        self.assertIsNone(g.reward_passed({'rewards':{'reward':None}}))

if __name__=='__main__': unittest.main()
