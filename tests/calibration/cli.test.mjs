import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { argumentsFor } from '../../scripts/calibration/cli.mjs';

const prepare=['prepare','--apply','--environment','production','--artifact-dir','sealed','--output-dir','private',
  '--request','request','--evidence','evidence','--headroom','headroom','--provider-review','review','--provider-proof','proof'];
test('CLI has no verifier override and requires explicit production scope and activation review',()=>{
  assert.equal(argumentsFor(prepare).command,'prepare');
  const start=['start',...prepare.slice(1),'--prepared','prepared','--quiescence-verified'];
  assert.equal(argumentsFor(start).command,'start');
  assert.equal(argumentsFor(['authorize',...start.slice(1)]).command,'authorize');
  for(const args of [[],prepare.filter(item=>item!=='--apply'),prepare.map(item=>item==='production'?'staging':item),
    [...prepare,'--skip-gate'],[...prepare,'--verifyGateEvidence','passed'],[...prepare,'--environment','production'],
    start.filter(item=>item!=='--quiescence-verified'),
    ['authorize',...start.slice(1).filter(item=>item!=='--quiescence-verified')],
    ['sync-secret',...start.slice(1)]]) assert.throws(()=>argumentsFor(args));
  for(const command of ['stop','finish']) assert.equal(argumentsFor([command,'--apply','--environment','production',
    '--artifact-dir','sealed','--output-dir','private','--prepared','prepared']).command,command);
});
test('entrypoint failures expose only fixed categories, never arguments, paths or credentials',async()=>{
  const error=await promisify(execFile)(process.execPath,['scripts/calibration/cli.mjs','start','--password','SYNTHETIC-PRIVATE'],
    {env:{...process.env,DATAFORSEO_APIKEY_BASE64:'SYNTHETIC-PRIVATE-ENV'}}).catch(error=>error);
  assert.equal(error.code,1);assert.equal(error.stdout,'');
  assert.deepEqual(JSON.parse(error.stderr),{ok:false,operation:'production_calibration',
    code:'calibration_failed_review_private_intent_no_retry',calibrationReview:'not_established'});
  assert.ok(!error.stderr.includes('SYNTHETIC-PRIVATE'));
});
