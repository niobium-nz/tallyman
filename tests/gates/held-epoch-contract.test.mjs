import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync,readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  requireHeldEpoch, proposeHeldEpochClaim, verifyHeldEpochClaim, verifyClaimWriteResult,
  proposeHeldEpochClosure,EPOCH_CLAIM_INSERT_SQL
} from '../../scripts/gates/held-epoch-contract.mjs';
import { EPOCH_ROWS_SQL,EPOCH_ROWS_PARAMS,EPOCH_CLAIM_ID,EPOCH_CLOSED_ID,EPOCH_CLAIM_TYPE,
  EPOCH_CLOSED_TYPE,EPOCH_SUBJECT,evaluateOrdinaryEpochGuard } from '../../scripts/gates/epoch-guard.mjs';

const fakeTarget=Object.freeze({environment:'staging',accountId:'a'.repeat(32),workerName:'tallyman-staging',
  workerTag:'fictional-stable-tag',ownershipMarker:'tallyman:v1:staging',
  databaseId:'11111111-1111-4111-8111-111111111111',queueId:'b'.repeat(32)});
const source=Object.freeze({commit:'c'.repeat(40),runId:'12345',runAttempt:'1',
  artifactDigest:'d'.repeat(64),bytesDigest:'e'.repeat(64),versionId:'22222222-2222-4222-8222-222222222222'});
const originalRaw=JSON.stringify({schemaVersion:1,environment:'staging',commit:source.commit,runId:source.runId,
  runAttempt:source.runAttempt,artifactDigest:source.artifactDigest,deployedVersion:source.versionId,
  state:'passed',scansPaused:true,smokeCoverage:'empty'});
const sourceId='release-12345-1-staging',privateIntentDigest='f'.repeat(64);
const choice={hold:'held-v1',target:fakeTarget,source,privateIntentDigest};
const claims=(options={})=>proposeHeldEpochClaim({...choice,rows:[],originalReleaseRaw:originalRaw,createdAt:10,...options});
const receiptHashes={privateClosureIntentDigest:'1'.repeat(64),restorationReceiptDigest:'2'.repeat(64),
  quiescenceReceiptDigest:'3'.repeat(64),ledgerReceiptDigest:'4'.repeat(64)};
const markerRows=db=>db.prepare(EPOCH_ROWS_SQL).all(...EPOCH_ROWS_PARAMS).map(x=>({...x}));
function fixture(t){
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const root=new URL('../../migrations/',import.meta.url);
  for(const n of readdirSync(root).sort())db.exec(readFileSync(new URL(n,root),'utf8'));
  db.prepare("INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json) VALUES(?,'release_record','release',?,?)").run(sourceId,5,originalRaw);
  return db;
}
function write(db,p){return db.prepare(p.statement.sql).all(...p.statement.params).map(x=>({...x}));}
function seedScan(db,state='complete'){
  db.exec("INSERT INTO businesses VALUES('fictional-business','fictional',0); INSERT INTO configs VALUES('cfg','fictional-business',1,'{}','fictional',1); INSERT INTO monthly_budgets VALUES('2026-12',1000000,'fictional'); INSERT INTO keywords VALUES('keyword','cfg','fictional','series'); INSERT INTO grid_points VALUES('cfg',0,0,0,0,0)");
  db.prepare("INSERT INTO scans(id,business_id,config_id,schedule_slot,scheduled_at,budget_month,spend_phase,expected_jobs,unit_reservation_microusd,reserved_microusd,state,created_at,deadline_at) VALUES('scan','fictional-business','cfg','slot',1,'2026-12','development',1,1,1,?,1,2)").run(state);
}
test('held-only admission, not a default, and fixed proposal is immutable',()=>{
  for(const hold of [undefined,null,'unclaimed-v1','closed-v1','held','HELD-v1'])assert.throws(()=>requireHeldEpoch(hold),{code:'held_epoch_required'});
  const p=claims(); assert.equal(p.disposition,'proposal_only'); assert.ok(Object.isFrozen(p)&&Object.isFrozen(p.claim)&&Object.isFrozen(p.statement)&&Object.isFrozen(p.statement.params));
  assert.equal(p.statement.sql,EPOCH_CLAIM_INSERT_SQL);assert.equal(p.claim.id,EPOCH_CLAIM_ID);assert.equal(p.claim.event_type,EPOCH_CLAIM_TYPE);assert.equal(p.claim.subject_id,EPOCH_SUBJECT);
  assert.doesNotMatch(p.statement.sql,/ON CONFLICT|UPDATE|REPLACE|DELETE/i);
});
test('exact real-schema local fictional INSERT success and immutable held claim',t=>{
 const db=fixture(t),p=claims(); assert.deepEqual(markerRows(db),[]);
 const returned=write(db,p); assert.deepEqual(returned,[p.claim]);
 assert.equal(verifyClaimWriteResult({proposal:p,rows:returned,readbackRows:markerRows(db)}).state,'readback_matched');
 const held=verifyHeldEpochClaim({...choice,rows:markerRows(db)});
 assert.equal(held.claimDigest,createHash('sha256').update(p.claim.details_json).digest('hex'));
 assert.throws(()=>claims({rows:markerRows(db)}),{code:'held_epoch_prior_rows'});
 assert.deepEqual(write(db,p),[]);assert.deepEqual(markerRows(db),[p.claim]);
});
for(const [name,change] of [
 ['database pause removed',db=>db.exec('UPDATE operational_control SET scans_paused=0')],
 ['recovery active',db=>db.exec('UPDATE recovery_control SET active=1')],
 ['development disabled',db=>db.exec("UPDATE spending_phases SET enabled=0 WHERE id='development'")],
 ['production enabled',db=>db.exec("UPDATE spending_phases SET enabled=1 WHERE id='production'")],
 ['enabled business',db=>db.exec("INSERT INTO businesses VALUES('fictional','fictional',1)")],
 ['schedule',db=>{seedScan(db);db.exec("INSERT INTO schedules VALUES('fictional-business','cfg','Pacific/Auckland','next',1)") }],
 ['unfinished scan',db=>seedScan(db,'planned')],
 ['prior terminal scan',db=>seedScan(db,'complete')],
 ['unfinished job',db=>{seedScan(db);db.exec("INSERT INTO jobs(id,scan_id,config_id,keyword_id,point_index,state) VALUES('job','scan','cfg','keyword',0,'pending')")}],
 ['prior terminal job',db=>{seedScan(db);db.exec("INSERT INTO jobs(id,scan_id,config_id,keyword_id,point_index,state) VALUES('job','scan','cfg','keyword',0,'pending'); UPDATE jobs SET state='cancelled' WHERE id='job'")}],
 ['unknown job',db=>{seedScan(db);db.exec("INSERT INTO jobs(id,scan_id,config_id,keyword_id,point_index,state) VALUES('job','scan','cfg','keyword',0,'pending'); UPDATE jobs SET state='unknown',paid_attempts=1,started_at=1 WHERE id='job'") }],
 ['unreviewed evidence',db=>db.exec("INSERT INTO recovery_evidence(recovery_id,job_id,scan_id,prior_state,started_at) VALUES('fictional-recovery','fictional-job','fictional-scan','unknown',1)")],
 ['prior reviewed recovery evidence',db=>db.exec("INSERT INTO recovery_evidence(recovery_id,job_id,scan_id,prior_state,started_at,review_state) VALUES('fictional-recovery','fictional-job','fictional-scan','unknown',1,'reviewed_known')")],
 ['held recovery reservation',db=>db.exec("INSERT INTO recovery_reservations VALUES('fictional','phase','development',1,1)")],
 ['prior zero reservation tombstone',db=>db.exec("INSERT INTO recovery_reservations VALUES('fictional','phase','development',0,1)")],
 ['prior recovery slot',db=>db.exec("INSERT INTO recovery_slots VALUES('fictional-business','fictional-slot','fictional-recovery')")],
 ['original exact bytes changed',db=>db.prepare("UPDATE audit_events SET details_json=? WHERE id=?").run(originalRaw.replace('"passed"','"failed"'),sourceId)],
 ['orphan marker type',db=>db.prepare('INSERT INTO audit_events VALUES(?,?,?,?,?)').run('other',EPOCH_CLOSED_TYPE,'other',1,'{}')],
 ['orphan marker subject',db=>db.prepare('INSERT INTO audit_events VALUES(?,?,?,?,?)').run('other','other',EPOCH_SUBJECT,1,'{}')],
 ['orphan marker id',db=>db.prepare('INSERT INTO audit_events VALUES(?,?,?,?,?)').run(EPOCH_CLOSED_ID,'other','other',1,'{}')]
])test('atomic pre-effect refusal: '+name,t=>{
 const db=fixture(t),p=claims(); change(db);
 assert.deepEqual(write(db,p),[]);assert.equal(markerRows(db).filter(r=>r.id===EPOCH_CLAIM_ID).length,0);
});
test('existing accounting trigger independently refuses invalid development ceiling drift',t=>{
 const db=fixture(t);
 for(const v of ['NULL','1000001'])assert.throws(()=>db.exec("UPDATE spending_phases SET cumulative_cap_microusd="+v+" WHERE id='development'"),/development_ceiling_exceeded/);
 assert.deepEqual(markerRows(db),[]);
});
test('source/target/private intent and raw original must match exact admissible facts',()=>{
 for(const v of [
  {target:{...fakeTarget,workerName:'tallyman-production'}},
  {source:{...source,bytesDigest:'not-a-digest'}},
  {source:{...source,versionId:'unrelated-version'}},
  {source:{...source,extra:'unexpected'}},
  {privateIntentDigest:'bad'},
  {createdAt:0},
  {originalReleaseRaw:' '+originalRaw},
  {originalReleaseRaw:originalRaw.replace('"passed"','"failed"')},
  {originalReleaseRaw:JSON.stringify({...JSON.parse(originalRaw),restoration:{}})},
  {originalReleaseRaw:JSON.stringify({...JSON.parse(originalRaw),bytesDigest:'0'.repeat(64)})},
 ])assert.throws(()=>claims(v));
});
test('exact held claim refuses missing, closed, duplicate, malformed, or source drift',()=>{
 const p=claims(),q=p.claim;
 for(const v of [
  {rows:[]},{rows:[q,q]},{rows:[{...q,id:EPOCH_CLOSED_ID}]},
  {rows:[{...q,details_json:' '+q.details_json}]},
  {rows:[{...q,created_at:q.created_at+1}]},
  {target:{...fakeTarget,workerTag:'different-tag'},rows:[q]},
  {source:{...source,artifactDigest:'0'.repeat(64)},rows:[q]},
  {privateIntentDigest:'0'.repeat(64),rows:[q]},
  {hold:'closed-v1',rows:[q]}
 ])assert.throws(()=>verifyHeldEpochClaim({...choice,...v}));
});
test('claim write response must match exact bytes, not a presumed effect',()=>{
 const p=claims();
 for(const rows of [undefined,[],[p.claim,p.claim],[{...p.claim,details_json:'{}'}]])
  assert.throws(()=>verifyClaimWriteResult({proposal:p,rows,readbackRows:[p.claim]}),{code:'held_epoch_claim_write_unconfirmed'});
 for(const readbackRows of [undefined,[],[p.claim,p.claim],[{...p.claim,details_json:'{}'}]])
  assert.throws(()=>verifyClaimWriteResult({proposal:p,rows:[p.claim],readbackRows}),{code:'held_epoch_claim_write_unconfirmed'});
 for(const proposal of [{...p},structuredClone(p),{claim:p.claim},undefined])
  assert.throws(()=>verifyClaimWriteResult({proposal,rows:[p.claim],readbackRows:[p.claim]}),{code:'held_epoch_claim_proposal_unverified'});
});
test('closure is a pure proposal binding exact original claim and all receipts; ordinary closed compatibility',()=>{
 const claim=claims().claim;
 const closure=proposeHeldEpochClosure({...choice,rows:[claim],receipts:receiptHashes,createdAt:20});
 assert.equal(closure.disposition,'proposal_only');assert.equal(closure.closure.id,EPOCH_CLOSED_ID);
 assert.equal(Object.hasOwn(closure,'statement'),false);
 assert.equal(JSON.parse(closure.closure.details_json).claimDigest,createHash('sha256').update(claim.details_json).digest('hex'));
 assert.deepEqual(evaluateOrdinaryEpochGuard({hold:'closed-v1',target:fakeTarget,rows:[claim,closure.closure]}),{state:'closed',ordinaryAdmission:true});
 for(const options of [{rows:[]},{hold:'unclaimed-v1'},{createdAt:9},{receipts:{...receiptHashes,ledgerReceiptDigest:'bad'}},
  {receipts:{...receiptHashes,extra:'0'.repeat(64)}},{rows:[claim,closure.closure]}])
  assert.throws(()=>proposeHeldEpochClosure({...choice,rows:[claim],receipts:receiptHashes,createdAt:20,...options}));
});
