import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import pilot from '../../docs/design/contracts/pilot.example.json' with { type: 'json' };
import { buildCalibrationPlan } from '../../scripts/calibration/plan.mjs';
import { inspectCalibrationState } from '../../scripts/calibration/state.mjs';
import { CPU_RECORD_ID } from '../../src/worker/usage.ts';
const NOW=1800000000, COMMIT='a'.repeat(40), plain=value=>JSON.parse(JSON.stringify(value));
const target={environment:'production',workerName:'tallyman-production',databaseId:'database-production',queueId:'queue-production'};
function execute(db,statements) {
  db.exec('BEGIN IMMEDIATE');
  try { const result=statements.map(s=>plain(db.prepare(s.sql).all(...s.params))); db.exec('COMMIT'); return result; }
  catch(error) { db.exec('ROLLBACK'); throw error; }
}
async function setup(t,{prepared=true,priorBusiness=false}={}) {
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close()); db.exec('PRAGMA foreign_keys=ON');
  for(const name of readdirSync('migrations').filter(n=>n.endsWith('.sql')).sort()) db.exec(readFileSync(`migrations/${name}`,'utf8'));
  const plan=await buildCalibrationPlan({approvalId:'state-test',pilotConfig:structuredClone(pilot),keyword:pilot.keywords[0],outerPointIndexes:[0,48],
    sourceCommit:COMMIT,artifactDigest:'b'.repeat(64),bytesDigest:'c'.repeat(64),gateEvidenceSha256:'d'.repeat(64),now:NOW});
  const source={id:'release-123-1-production',event_type:'release_record',subject_id:'release',created_at:NOW-1,
    details_json:JSON.stringify({schemaVersion:1,environment:'production',state:'passed',scansPaused:true,runId:'123',runAttempt:'1',commit:COMMIT,
      artifactDigest:'b'.repeat(64),bytesDigest:'c'.repeat(64),deployedVersion:'00000000-0000-4000-8000-000000000001'})};
  db.prepare('INSERT INTO audit_events VALUES(?,?,?,?,?)').run(...Object.values(source));
  if(priorBusiness) db.prepare('INSERT INTO businesses VALUES(?,?,0)').run(plan.businessId,pilot.business.name);
  if(prepared) execute(db,plan.statements);
  let reads=0,at=NOW+10;
  const context={plan,source,state:{environment:'production',workerName:target.workerName,database:{id:target.databaseId},queue:{id:target.queueId}},
    now:()=>at,operator:{async query(sql,params){ reads++;return plain(db.prepare(sql).all(...params)); }}};
  return {db,plan,context,reads:()=>reads,at:value=>{at=value;},inspect:(phase='prepared',options={})=>inspectCalibrationState(context,{phase,...options})};
}
function active(f){f.db.exec("UPDATE operational_control SET scans_paused=0; UPDATE businesses SET enabled=1; UPDATE scans SET state='running'");}
function paid(f,id,state='request_started'){
  f.db.prepare("UPDATE jobs SET state='claimed',claim_token=?,lease_until=? WHERE id=?").run(`token-${id}`,NOW+60,id);
  f.db.prepare("UPDATE jobs SET state='request_started',paid_attempts=1,started_at=?,lease_until=? WHERE id=?").run(NOW+1,NOW+61,id);
  if(state!=='request_started')f.db.prepare('UPDATE jobs SET state=?,finished_at=?,error_code=? WHERE id=?').run(state,NOW+2,'provider_unknown',id);
}
function finish(f){
  for(const [i,id] of f.plan.jobIds.entries()){
    paid(f,id);
    if(i===2)f.db.prepare("UPDATE jobs SET state='unknown',finished_at=?,error_code='provider_timeout' WHERE id=?").run(NOW+3,id);
    else f.db.prepare("UPDATE jobs SET state='succeeded',finished_at=?,outcome=?,rank=?,observed_at=?,provider_task_id=?,provider_cost_microusd=2000 WHERE id=?")
      .run(NOW+3,i===0?'ranked':'not_found',i===0?2:null,NOW+2,`task-${i}`,id);
  }
  f.db.prepare("UPDATE scans SET state='partial',finished_at=? WHERE id=?").run(NOW+3,f.plan.scanId);
  f.db.prepare('INSERT INTO scan_summaries VALUES(?,?,3,2,23,1,1,?)').run(f.plan.scanId,f.plan.keywordIds[0],NOW+3);
}
function cpu(reviewed=true,at=NOW){return JSON.stringify({version:1,...target,metric:{quality:'measured',source:'cloudflare_workers_logs',scope:'worker',
  coverage:'complete',value:1,windowStart:Math.floor(at/86400)*86400,windowEnd:at,observedAt:at,reason:null},
  reviewedAt:reviewed?at:null,approvalId:reviewed?'reviewed-cpu':null});}
function insertCpu(f,raw){f.db.prepare("INSERT INTO audit_events VALUES(?,'usage_cpu_signal','usage',?,?)").run(CPU_RECORD_ID,NOW,raw);}

test('empty and prepared states are single reads with a read-only atomic guard',async t=>{
  for(const priorBusiness of [false,true]){
    const f=await setup(t,{prepared:false,priorBusiness}),before=f.db.prepare('SELECT total_changes() n').get().n;
    const empty=await f.inspect('empty'); assert.equal(f.reads(),1);
    assert.deepEqual(execute(f.db,[empty.guard]),[[{guarded:1}]]);assert.equal(f.db.prepare('SELECT total_changes() n').get().n,before);
    execute(f.db,[empty.guard,...f.plan.statements]);const prepared=await f.inspect();
    assert.equal(prepared.snapshot.jobs.length,3);assert.equal(prepared.snapshot.points.length,3);
    assert.equal(prepared.snapshot.ledger[0].reserved_microusd,7500);assert.equal(prepared.cpuSnapshot,null);
    assert.deepEqual(execute(f.db,[prepared.guard]),[[{guarded:1}]]);await assert.rejects(f.inspect('empty'));
  }
});
test('canonical plan and exact source cannot be substituted',async t=>{
  for(const mutate of [f=>{f.context.plan={...f.plan,jobIds:[...f.plan.jobIds].reverse()};},
    f=>{f.context.plan={...f.plan,expected:{...f.plan.expected,jobs:4}};},
    f=>{f.context.source={...f.context.source,created_at:NOW+100};},
    f=>{f.context.source={...f.context.source,details_json:f.context.source.details_json.replace('passed','failed')};},
    f=>f.db.prepare("UPDATE audit_events SET details_json='{}' WHERE id=?").run(f.plan.approvalJournalId),
    f=>f.db.prepare('UPDATE audit_events SET created_at=created_at+1 WHERE id=?').run(f.context.source.id)]){
    const f=await setup(t);mutate(f);await assert.rejects(f.inspect());
  }
});
test('prepared refuses claim, publication, delivery or paid progress',async t=>{
  for(const mutate of [f=>f.db.prepare("UPDATE jobs SET state='claimed',claim_token='token',lease_until=? WHERE id=?").run(NOW+60,f.plan.jobIds[0]),
    f=>f.db.prepare('UPDATE jobs SET last_enqueued_at=? WHERE id=?').run(NOW,f.plan.jobIds[0]),
    f=>f.db.prepare("INSERT INTO audit_events VALUES('publish','queue_publication',?,?,'{}')").run(f.plan.jobIds[0],NOW),
    f=>f.db.prepare("INSERT INTO audit_events VALUES('delivery','queue_delivery',?,?,'{}')").run(f.plan.jobIds[0],NOW),
    f=>paid(f,f.plan.jobIds[0]),f=>f.db.prepare('DELETE FROM jobs WHERE id=?').run(f.plan.jobIds[0])]){
    const f=await setup(t);mutate(f);await assert.rejects(f.inspect());
  }
});
test('active permits runtime pause, terminal requires real matching summary',async t=>{
  const f=await setup(t);active(f);paid(f,f.plan.jobIds[0]);await f.inspect('active');
  f.db.exec('UPDATE operational_control SET scans_paused=1');await f.inspect('active');await assert.rejects(f.inspect('terminal'));
  const done=await setup(t);active(done);finish(done);const result=await done.inspect('terminal');
  assert.equal(result.snapshot.summaries[0].rank_score_sum,23);
  done.db.exec('UPDATE scan_summaries SET rank_score_sum=24');await assert.rejects(done.inspect('terminal'),/summary/);
});
test('stopped permits expiry and unfinished finalization without claiming completion',async t=>{
  const f=await setup(t);active(f);for(const id of f.plan.jobIds)paid(f,id,'unknown');
  await f.inspect('active');await assert.rejects(f.inspect('terminal'));
  f.db.exec('UPDATE operational_control SET scans_paused=1; UPDATE businesses SET enabled=0');f.at(NOW+90000);await f.inspect('stopped');
  const pending=await setup(t);pending.at(NOW+90000);await pending.inspect('stopped');await assert.rejects(pending.inspect(),/deadline/);
});

test('controls, recovery, schedule, missing safeguards and unrelated work fail closed',async t=>{
  for(const mutate of [f=>f.db.exec('UPDATE operational_control SET scans_paused=0'),
    f=>f.db.exec('UPDATE recovery_control SET active=1'),f=>f.db.prepare('UPDATE recovery_control SET blocked_before=?').run(NOW),
    f=>f.db.exec("UPDATE spending_phases SET enabled=1 WHERE id='production'"),f=>f.db.exec("UPDATE spending_phases SET enabled=0 WHERE id='development'"),
    f=>f.db.exec("INSERT INTO businesses VALUES('unrelated','Unrelated',1)"),
    f=>f.db.prepare("INSERT INTO schedules VALUES(?,?,'Pacific/Auckland','2027-01-20',?)").run(f.plan.businessId,f.plan.configId,NOW),
    f=>f.db.prepare('INSERT INTO recovery_slots VALUES(?,?,?)').run(f.plan.businessId,f.plan.expected.scheduleSlot,'incident'),
    f=>f.db.exec('DROP TRIGGER prevent_paid_replay')]){
    const f=await setup(t);mutate(f);await assert.rejects(f.inspect());
  }
});
test('tighter caps and recovered accounting preserve held capacity',async t=>{
  for(const mutate of [f=>f.db.exec('UPDATE monthly_budgets SET cap_microusd=7499'),
    f=>f.db.exec("UPDATE spending_phases SET cumulative_cap_microusd=7499 WHERE id='development'"),
    f=>f.db.prepare("INSERT INTO recovery_reservations VALUES('incident','phase','development',993000,?)").run(NOW),
    f=>f.db.prepare("INSERT INTO recovery_reservations VALUES('incident','month',?,4993000,?)").run(f.plan.expected.budgetMonth,NOW)]){
    const f=await setup(t);mutate(f);await assert.rejects(f.inspect(),/budget/);
  }
  const empty=await setup(t,{prepared:false});empty.db.exec("UPDATE spending_phases SET cumulative_cap_microusd=7499 WHERE id='development'");
  await assert.rejects(empty.inspect('empty'),/capacity/);
});
test('daily capacity includes paid evidence restored without jobs',async t=>{
  const f=await setup(t),insert=f.db.prepare("INSERT INTO recovery_evidence VALUES('incident',?,'old-scan','unknown',?,NULL,'reviewed_unknown')");
  for(let index=0;index<242;index++)insert.run(`lost-${index}`,NOW);
  assert.equal((await f.inspect()).snapshot.paidToday,242);
  insert.run('lost-242',NOW);await assert.rejects(f.inspect(),/daily_capacity/);
  f.at(Math.floor(NOW/86400)*86400+86400);assert.equal((await f.inspect()).snapshot.paidToday,0);
});
test('reviewed historical CPU watermark is accepted; malformed, target or unreviewed signals reject',async t=>{
  for(const raw of [cpu(false),cpu().replace('tallyman-production','tallyman-staging'),'{}']){
    const f=await setup(t);insertCpu(f,raw);await assert.rejects(f.inspect());
  }
  const f=await setup(t),raw=cpu(true,NOW-86400);insertCpu(f,raw);
  assert.equal((await f.inspect('prepared',{expectedCpu:raw})).cpuSnapshot,raw);
  await assert.rejects(f.inspect('prepared',{expectedCpu:null}),/cpu_changed/);
});
test('all prefix and approval-subject journals enter the guarded snapshot',async t=>{
  const f=await setup(t),initial=await f.inspect();
  const extra={id:`${f.plan.approvalJournalId}-activation-intent`,event_type:'calibration_activation_intent',subject_id:f.plan.approvalId,
    created_at:NOW+1,details_json:'{}'};
  f.db.prepare('INSERT INTO audit_events VALUES(?,?,?,?,?)').run(...Object.values(extra));
  await assert.rejects(f.inspect('prepared',{expectedJournalRows:initial.snapshot.journals}),/journals_changed/);
  assert.throws(()=>execute(f.db,[initial.guard]));
  assert.equal((await f.inspect('prepared',{expectedJournalRows:[...initial.snapshot.journals,extra]})).snapshot.journals.length,2);
  f.db.prepare("INSERT INTO audit_events VALUES('different-id','calibration_approved',?,?,'{}')").run(f.plan.approvalId,NOW+1);
  await assert.rejects(f.inspect(),/approval/);
});
test('source, CPU, accounting, control, publication and journal races roll back journal writes',async t=>{
  for(const mutate of [f=>f.db.prepare('UPDATE audit_events SET created_at=created_at+1 WHERE id=?').run(f.context.source.id),
    f=>insertCpu(f,cpu()),f=>f.db.prepare("INSERT INTO recovery_reservations VALUES('new','phase','development',1,?)").run(NOW),
    f=>f.db.exec("UPDATE operational_control SET reason='changed'"),
    f=>f.db.prepare("INSERT INTO audit_events VALUES('published','queue_publication',?,?,'{}')").run(f.plan.jobIds[0],NOW),
    f=>f.db.prepare("INSERT INTO audit_events VALUES(?,'calibration_other',?,?,'{}')").run(`${f.plan.approvalJournalId}-race`,f.plan.approvalId,NOW)]){
    const f=await setup(t),state=await f.inspect();mutate(f);
    assert.throws(()=>execute(f.db,[state.guard,{sql:"INSERT INTO audit_events VALUES('must-rollback','test','test',?,'{}')",params:[NOW]}]));
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE id='must-rollback'").get().n,0);
  }
});
test('bounded reads reject malformed, oversized, truncated and excessive snapshots',async t=>{
  const f=await setup(t),query=f.context.operator.query;
  for(const response of [[],[{snapshot:'bad json'}],[{snapshot:'x'.repeat(512001)}]]){
    f.context.operator.query=async()=>response;await assert.rejects(f.inspect());
  }
  for(const alter of [value=>value.jobs.pop(),value=>{value.cohortAudits=Array.from({length:1001},()=>({}));}]){
    f.context.operator.query=async(sql,params)=>{const result=await query(sql,params),value=JSON.parse(result[0].snapshot);alter(value);return [{snapshot:JSON.stringify(value)}];};
    await assert.rejects(f.inspect());
  }
});
test('owned containment survives alerts, expired deadlines, tightened caps and recovery without erasing evidence',async t=>{
  const f=await setup(t);active(f);paid(f,f.plan.jobIds[0]);
  f.db.exec("UPDATE monthly_budgets SET cap_microusd=1; UPDATE spending_phases SET cumulative_cap_microusd=1 WHERE id='development'");
  insertCpu(f,'{}');f.db.exec('UPDATE recovery_control SET active=1');f.at(NOW+90000);
  const before=f.db.prepare('SELECT total_changes() n').get().n,state=await f.inspect('owned');
  assert.equal(state.snapshot.jobs[0].paid_attempts,1);assert.deepEqual(execute(f.db,[state.guard]),[[{guarded:1}]]);
  assert.equal(f.db.prepare('SELECT total_changes() n').get().n,before);
  await assert.rejects(f.inspect('active'));
  f.db.exec('UPDATE operational_control SET scans_paused=1; UPDATE businesses SET enabled=0');await f.inspect('owned');
  f.db.exec("INSERT INTO businesses VALUES('other','Other',1)");await assert.rejects(f.inspect('owned'),/unrelated/);
});

test('daily UNION counts a retained paid identity and its recovery copy only once',async t=>{
  const f=await setup(t);
  f.db.prepare(`INSERT INTO scans(id,business_id,config_id,schedule_slot,scheduled_at,budget_month,spend_phase,
    expected_jobs,unit_reservation_microusd,reserved_microusd,state,created_at,deadline_at)
    VALUES('prior-scan',?,?,'manual:prior',?,?,'development',3,2500,7500,'planned',?,?)`)
    .run(f.plan.businessId,f.plan.configId,NOW-100,f.plan.expected.budgetMonth,NOW-100,NOW+86000);
  for(const [i,point] of f.plan.configuration.points.entries()){
    const id=`prior-job-${i}`;
    f.db.prepare('INSERT INTO jobs(id,scan_id,config_id,keyword_id,point_index) VALUES(?,?,?,?,?)')
      .run(id,'prior-scan',f.plan.configId,f.plan.keywordIds[0],point.pointIndex);
    paid(f,id,'unknown');
    f.db.prepare("INSERT INTO recovery_evidence VALUES('prior-incident',?,'prior-scan','unknown',?,NULL,'reviewed_unknown')").run(id,NOW+1);
  }
  f.db.prepare("UPDATE scans SET state='partial',finished_at=? WHERE id='prior-scan'").run(NOW+2);
  assert.equal((await f.inspect()).snapshot.paidToday,3);
  f.db.prepare("INSERT INTO recovery_evidence VALUES('other-incident','missing-job','missing-scan','unknown',?,NULL,'reviewed_unknown')").run(NOW+1);
  assert.equal((await f.inspect()).snapshot.paidToday,4);
});
