import { afterEach, expect, test } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import pilot from '../../docs/design/contracts/pilot.example.json';
import { prepareConfig, validateConfig } from '../../src/db/config';
import { modelFirstWeeklyPaused, type LocalSnapshot, type LocalRequest } from '../../scripts/first-weekly-model';
const COMMIT='a'.repeat(40), NOW=Date.parse('2027-03-30T12:00:00Z')/1000;
const opened:DatabaseSync[]=[];
afterEach(()=>{for(const db of opened.splice(0))db.close();});
const TABLES=['businesses','configs','keywords','grid_points','schedules','monthly_budgets','spending_phases','scans','jobs','scan_summaries','recovery_control','recovery_reservations','recovery_evidence','recovery_slots','operational_control','audit_events'] as const;
function snapshot(db:DatabaseSync):LocalSnapshot {return Object.fromEntries(TABLES.map(t=>[t,db.prepare(`SELECT * FROM ${t}`).all().map(r=>({...r}))])) as unknown as LocalSnapshot;}
async function create(now=NOW) {
 const db=new DatabaseSync(':memory:');opened.push(db);db.exec('PRAGMA foreign_keys=ON');
 for(const name of readdirSync('migrations').filter(n=>n.endsWith('.sql')).sort())db.exec(readFileSync(`migrations/${name}`,'utf8'));
 const business=pilot.business;db.prepare('INSERT INTO businesses VALUES(?,?,0)').run(business.id,business.name);
 const add=async(value:unknown,id:string,revision:number)=>{
  const p=await prepareConfig(value,{id,revision,sourceCommit:COMMIT,createdAt:now-100000});
  db.prepare('INSERT INTO configs VALUES(?,?,?,?,?,?)').run(id,business.id,revision,JSON.stringify(p.config),COMMIT,p.createdAt);
  for(const k of p.keywords)db.prepare('INSERT INTO keywords VALUES(?,?,?,?)').run(k.id,id,k.term,k.seriesKey);
  for(const pt of p.points)db.prepare('INSERT INTO grid_points VALUES(?,?,?,?,?,?)').run(id,pt.pointIndex,pt.row,pt.column,pt.latitude,pt.longitude);
  return p;
 };
 await add(pilot,'weekly',2);
 const cal=validateConfig(pilot);cal.keywords=['dumplings'];cal.grid.excludedPointIndexes=Array.from({length:49},(_,i)=>i).filter(i=>![0,24,48].includes(i));
 const config=await add(cal,'cal',1), at=now-172800;
 const month='2027-03';db.prepare('INSERT INTO monthly_budgets VALUES(?,?,?)').run(month,5000000,COMMIT);
 db.prepare("INSERT INTO scans VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run('cal-scan',business.id,'cal','manual:calibration',at,month,'development',3,2500,7500,'complete',at,at+86400,at+20);
 for(const p of config.points){const id=`cal-${p.pointIndex}`;db.prepare('INSERT INTO jobs(id,scan_id,config_id,keyword_id,point_index) VALUES(?,?,?,?,?)').run(id,'cal-scan','cal',config.keywords[0]!.id,p.pointIndex);
  db.prepare("UPDATE jobs SET state='succeeded',paid_attempts=1,started_at=?,finished_at=?,outcome='ranked',rank=2,observed_at=?,provider_task_id=?,provider_cost_microusd=2000 WHERE id=?").run(at,at+10,at+10,`fictional-${id}`,id);}
 const request:LocalRequest={configId:'weekly',sourceCommit:COMMIT,now,suppliedWorkerHardOff:true};
 return {db,request,before:snapshot(db)};
}
// The only SQL write harness is in this test and accepts its own in-memory DB.
// It is not an application or D1 adapter. Compare all rows within transaction.
async function runFixture(db:DatabaseSync,request:LocalRequest,before:LocalSnapshot,forceConflict=false) {
 db.exec('BEGIN IMMEDIATE');
 try {
  const result=await modelFirstWeeklyPaused({request,before,current:snapshot(db)});
  if(!result.replay){
   for(const p of result.next.spending_phases)expect(db.prepare('UPDATE spending_phases SET enabled=? WHERE id=?').run(Number(p.enabled),String(p.id)).changes).toBe(1);
   const s=result.next.schedules[0]!;
   db.prepare('INSERT INTO schedules VALUES(?,?,?,?,?)').run(String(s.business_id),String(s.active_config_id),String(s.timezone),String(s.next_slot),Number(s.next_due_at));
   if(forceConflict)throw new Error('fictional_write_conflict');
   const a=result.next.audit_events.at(-1)!;
   db.prepare('INSERT INTO audit_events VALUES(?,?,?,?,?)').run(String(a.id),String(a.event_type),String(a.subject_id),Number(a.created_at),String(a.details_json));
  }
  expect(snapshot(db)).toEqual(result.next);
  db.exec('COMMIT');return result;
 }catch(e){db.exec('ROLLBACK');throw e;}
}
test('local atomic paused first-weekly model preserves every ledger, budget and stop; exact replay is read-only',async()=>{
 const {db,before,request}=await create(), first=await runFixture(db,request,before);
 expect(first.authority).toBe(false);expect(first.externalEvidence).toBe('not_evaluated');expect(first.replay).toBe(false);
 expect(first.next.schedules).toEqual([{business_id:pilot.business.id,active_config_id:'weekly',timezone:'Pacific/Auckland',next_slot:'2027-03-31',next_due_at:Date.parse('2027-03-30T23:00:00Z')/1000}]);
 for(const table of TABLES.filter(t=>!['schedules','spending_phases','audit_events'].includes(t)))expect(first.next[table]).toEqual(before[table]);
 expect(first.next.spending_phases).toEqual([{id:'development',cumulative_cap_microusd:1000000,enabled:0},{id:'production',cumulative_cap_microusd:null,enabled:1}]);
 expect((await runFixture(db,request,before)).replay).toBe(true);
 expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});
test('exact equality compare refuses drift, and intermediate SQL failure rolls back every row',async()=>{
 const {db,request,before}=await create();
 await expect(runFixture(db,request,before,true)).rejects.toThrow('fictional_write_conflict');expect(snapshot(db)).toEqual(before);
 db.prepare("UPDATE operational_control SET reason='drift' WHERE id=1").run();const changed=snapshot(db);
 await expect(runFixture(db,request,before)).rejects.toThrow('local_first_weekly_model_refused');expect(snapshot(db)).toEqual(changed);
});
test('strictly future Wednesday uses existing Auckland slot across DST and exact noon',async()=>{
 const exact=Date.parse('2027-03-30T23:00:00Z')/1000,{request,before}=await create(exact);
 const r=await modelFirstWeeklyPaused({request,before,current:before});expect(r.next.schedules[0]?.next_slot).toBe('2027-04-07');expect(r.next.schedules[0]?.next_due_at).toBe(Date.parse('2027-04-07T00:00:00Z')/1000);
});
test('refuses malformed config, active or unknown/recovery state, prior schedule, tightened budget, paid-day collision and unverified hard-off',async()=>{
 const {request,before}=await create();
 const changes:Array<(s:LocalSnapshot)=>void>=[
  s=>{s.configs.find(c=>c.id==='weekly')!.config_json='{}';},s=>{s.grid_points.pop(); /* cal row does not matter, remove selected below */ s.grid_points=s.grid_points.filter(p=>!(p.config_id==='weekly'&&p.point_index===0));},
  s=>{s.businesses[0]!.enabled=1;},s=>{s.operational_control[0]!.scans_paused=0;},s=>{s.recovery_control[0]!.active=1;},s=>{s.jobs[0]!.state='unknown';},s=>{s.jobs[0]!.state='pending';},s=>{s.schedules.push({});},s=>{s.recovery_evidence.push({review_state:'unreviewed'});},s=>{s.monthly_budgets[0]!.cap_microusd=10000;},s=>{s.jobs[0]!.started_at=Date.parse('2027-03-30T00:01:00Z')/1000;},s=>{s.scans[0]!.reserved_microusd=0;},s=>{s.spending_phases[1]!.enabled=1;},s=>{s.audit_events.push({id:'first-weekly-paused-model'});},
 ];
 for(const change of changes){const v=structuredClone(before);change(v);await expect(modelFirstWeeklyPaused({request,before:v,current:v})).rejects.toThrow('local_first_weekly_model_refused');}
 await expect(modelFirstWeeklyPaused({request:{...request,suppliedWorkerHardOff:false as true},before,current:before})).rejects.toThrow('local_first_weekly_model_refused');
});
test('preserves tighter valid policies and immutable historical recovery reservation offsets without refund',async()=>{
 const {db,request}=await create();
 db.prepare("UPDATE spending_phases SET cumulative_cap_microusd=500000 WHERE id='development'").run();
 db.prepare("UPDATE monthly_budgets SET cap_microusd=1000000 WHERE month='2027-03'").run();
 db.prepare('INSERT INTO recovery_reservations VALUES(?,?,?,?,?)').run('fictional-recovery','phase','development',2000,request.now-1000);
 db.prepare('INSERT INTO recovery_reservations VALUES(?,?,?,?,?)').run('fictional-recovery','month','2027-03',2000,request.now-1000);
 const before=snapshot(db),result=await runFixture(db,request,before);
 expect(result.next.recovery_reservations).toEqual(before.recovery_reservations);
 expect(result.next.monthly_budgets).toEqual(before.monthly_budgets);
 expect(result.next.spending_phases[0]?.cumulative_cap_microusd).toBe(500000);
});
test('forged equal before/current snapshots cannot evade local singleton, unique, FK, rank and accounting integrity',async()=>{
 const {request,before}=await create();
 const changes:Array<(s:LocalSnapshot)=>void>=[
  s=>{s.jobs[0]!.observation=null;}, // unknown column
  s=>{s.jobs[0]!.outcome=null;},s=>{s.jobs[0]!.observed_at=null;},s=>{s.jobs[0]!.rank=21;},s=>{s.jobs[0]!.outcome='not_found';},
  s=>{s.jobs.push({...s.jobs[0]!});},s=>{s.jobs.push({...s.jobs[0]!,id:'other'});},
  s=>{s.configs.push({...s.configs[0]!});},s=>{s.configs.push({...s.configs[0]!,id:'other'});},
  s=>{s.jobs[0]!.scan_id='missing';},s=>{s.jobs[0]!.config_id='weekly';},s=>{s.jobs[0]!.keyword_id='missing';},s=>{s.jobs[0]!.point_index=1;},
  s=>{s.scans[0]!.expected_jobs=4;s.scans[0]!.reserved_microusd=10000;},s=>{s.scans[0]!.unit_reservation_microusd=1;},s=>{s.scans[0]!.budget_month='2027-09';},
  s=>{s.audit_events.push({id:'x',event_type:'x',subject_id:'x',created_at:1,details_json:'{'});},
 ];
 for(const change of changes){const v=structuredClone(before);change(v);await expect(modelFirstWeeklyPaused({request,before:v,current:v})).rejects.toThrow('local_first_weekly_model_refused');}
});
test('permanent recovery evidence may refer to a historical removed job and remains unchanged',async()=>{
 const {db,request}=await create();
 db.prepare('INSERT INTO recovery_evidence VALUES(?,?,?,?,?,?,?)').run('fictional-recovery','old-removed-job','old-removed-scan','succeeded',request.now-500000,'old-fictional-task','reviewed_known');
 const before=snapshot(db),result=await runFixture(db,request,before);
 expect(result.next.recovery_evidence).toEqual(before.recovery_evidence);
});
