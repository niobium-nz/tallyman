import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInitialPause} from '../../scripts/gates/initial-pause-runner.mjs';
const env={GITHUB_ACTIONS:'true',GITHUB_REPOSITORY:'niobium-nz/tallyman',GITHUB_REF:'refs/heads/main',
  GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_WORKFLOW_REF:'niobium-nz/tallyman/.github/workflows/initial-pause.yml@refs/heads/main',
  GITHUB_JOB:'initial-pause',GITHUB_SHA:'a'.repeat(40),GITHUB_RUN_ID:'1',GITHUB_RUN_ATTEMPT:'1'};
test('runner refuses untrusted, non-first attempt, and forbidden provider/monitoring configuration before any network',async()=>{
  for(const mutation of [{GITHUB_RUN_ATTEMPT:'2'},{GITHUB_REF:'refs/heads/other'},{GITHUB_EVENT_NAME:'schedule'},
    {GITHUB_JOB:'readiness'},{GITHUB_REPOSITORY:'fiction/clone'},{DATAFORSEO_APIKEY_BASE64:'fiction'},
    {MONITORING_ACCESS_SERVICE_TOKEN_ID:'fiction'}]) {
    let reads=0;const fetcher=async()=>{reads++;assert.fail('unexpected fetch');};
    await assert.rejects(runInitialPause({env:{...env,...mutation},ghFetch:fetcher,evidenceFetch:fetcher,statusFetch:fetcher}));
    assert.equal(reads,0);
  }
});
test('manual no-input first-attempt staging-only workflow uses shared serialization and exact protected credentials, no uploads or provider',async()=>{
  const workflow=await readFile(new URL('../../.github/workflows/initial-pause.yml',import.meta.url),'utf8');
  assert.match(workflow,/workflow_dispatch:/);
  assert.doesNotMatch(workflow,/\binputs:|\bschedule:|\bpush:|pull_request:|upload-artifact|DATAFORSEO|MONITORING_ACCESS/);
  assert.match(workflow,/environment: staging/);
  assert.match(workflow,/group: tallyman-cloudflare/);
  assert.match(workflow,/cancel-in-progress: false/);
  assert.match(workflow,/github\.run_attempt == '1'/);
  assert.match(workflow,/github\.repository == 'niobium-nz\/tallyman'.*github\.ref == 'refs\/heads\/main'/);
  const secrets=[...workflow.matchAll(/secrets\.([A-Z_]+)/g)].map(m=>m[1]).sort();
  assert.deepEqual(secrets,['ACCESS_SERVICE_TOKEN_ID','ACCESS_SERVICE_TOKEN_SECRET','CLOUDFLARE_ACCOUNT_ID','CLOUDFLARE_API_TOKEN',
    'TALLYMAN_ACCESS_EMAILS','TALLYMAN_GATE_EVIDENCE_PROOF_PIN','TALLYMAN_GATE_EVIDENCE_TOKEN']);
});
