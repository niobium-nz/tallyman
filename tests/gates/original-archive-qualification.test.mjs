import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve,dirname} from 'node:path';
import {qualifyOriginalArchive,qualificationFailure} from '../../scripts/gates/original-archive-qualification.mjs';
const env={GITHUB_ACTIONS:'true',GITHUB_REPOSITORY:'niobium-nz/tallyman',GITHUB_REF:'refs/heads/main',GITHUB_EVENT_NAME:'workflow_dispatch',
 GITHUB_SHA:'a'.repeat(40),GITHUB_RUN_ID:'99',GITHUB_RUN_ATTEMPT:'1',GITHUB_JOB:'original-archive-qualification',
 GITHUB_WORKFLOW_REF:'niobium-nz/tallyman/.github/workflows/original-archive-qualification.yml@refs/heads/main',TALLYMAN_STAGING_GATE_HOLD:'unclaimed-v1',GH_TOKEN:'fictional'};
test('qualification refuses any wrong protected context or evidence input before every remote request',async()=>{
 let calls=0;const fail=()=>{calls++;throw Error('not called');};
 for(const patch of [{GITHUB_RUN_ATTEMPT:'2'},{GITHUB_JOB:'original-custody'},{TALLYMAN_STAGING_GATE_HOLD:'held-v1'},{TALLYMAN_GATE_EVIDENCE_TOKEN:'fictional'},{TALLYMAN_GATE_EVIDENCE_PROOF_PIN:''}]){
  await assert.rejects(qualifyOriginalArchive({env:{...env,...patch},ghFetch:fail,statusFetch:fail,api:{get:fail,request:fail,write:fail}}),e=>{
    const summary=qualificationFailure(e);assert.equal(summary.failedStage,'protection');assert.equal(summary.durableCustody,'not_created');return true;
  });
 }
 assert.equal(calls,0);
});
test('native protection denial stays categorical with no extra calls or raw errors',async()=>{
 let calls=0;await assert.rejects(qualifyOriginalArchive({env,ghFetch:async()=>{calls++;return new Response('fictional private token',{status:403});}}),e=>{
  const s=qualificationFailure(e);assert.equal(s.failedStage,'protection');assert.ok(!JSON.stringify(s).includes('fictional private token'));return true;
 });assert.equal(calls,1);
});
test('fixed qualification workflow and transitive source graph cannot import private evidence adapters or pins',async()=>{
 const yaml=await readFile(new URL('../../.github/workflows/original-archive-qualification.yml',import.meta.url),'utf8');
 assert.match(yaml,/workflow_dispatch:/);assert.match(yaml,/group: tallyman-cloudflare/);assert.match(yaml,/environment: staging/);
 assert.doesNotMatch(yaml,/TALLYMAN_GATE_EVIDENCE_|DATAFORSEO|upload-artifact|schedule:|inputs:|environment: production/);
 const pending=[resolve('scripts/gates/original-archive-qualification.mjs')],seen=new Set();
 while(pending.length){const path=pending.pop();if(seen.has(path))continue;seen.add(path);
  assert.doesNotMatch(path,/evidence-(?:store|assets|pin)|initial-pause-journal|original-custody-(?:runner|append)/);
  const source=await readFile(path,'utf8');
  for(const match of source.matchAll(/(?:from\s*|import\s*)['"](\.[^'"]+)['"]/g))pending.push(resolve(dirname(path),match[1]));
 }
 assert.ok(seen.size>10);
});
