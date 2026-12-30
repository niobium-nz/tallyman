// Local model only: no database/transport, SQL statements, or real launch authorization.
import { isDeepStrictEqual as same } from 'node:util';
import pilot from '../docs/design/contracts/pilot.example.json';
import { prepareConfig, validateConfig, APPLICATION_MONTHLY_CAP_MICROUSD, DEVELOPMENT_CAP_MICROUSD, MAX_DAILY_PAID_ATTEMPTS } from '../src/db/config';
import { nextWeeklySlot } from '../src/worker/scheduler';

export type Row = Record<string, unknown>;
export interface LocalSnapshot {
  businesses: Row[]; configs: Row[]; keywords: Row[]; grid_points: Row[];
  schedules: Row[]; monthly_budgets: Row[]; spending_phases: Row[];
  scans: Row[]; jobs: Row[]; scan_summaries: Row[]; recovery_control: Row[];
  recovery_reservations: Row[]; recovery_evidence: Row[]; recovery_slots: Row[];
  operational_control: Row[]; audit_events: Row[];
}
export interface LocalRequest { configId: string; sourceCommit: string; now: number; suppliedWorkerHardOff: true }
const TABLES = ['businesses','configs','keywords','grid_points','schedules','monthly_budgets','spending_phases','scans','jobs','scan_summaries','recovery_control','recovery_reservations','recovery_evidence','recovery_slots','operational_control','audit_events'] as const;
const fail: (condition: unknown) => asserts condition = (condition) => { if (!condition) throw new Error('local_first_weekly_model_refused'); };
const nat = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && !Object.is(v,-0);
const exact = (v: object, keys: readonly string[]) => Object.keys(v).length === keys.length && keys.every(key => Object.hasOwn(v,key));
const rows = (values: Row[]) => values.map(v=>JSON.stringify(Object.entries(v).sort(([a],[b])=>a.localeCompare(b)))).sort();
function equivalent(a: LocalSnapshot,b: LocalSnapshot) { return TABLES.every(t=>same(rows(a[t]),rows(b[t]))); }
const ID='first-weekly-paused-model';
const event='first_weekly_paused_model';
const reservation=245*2500;
const total=(values: unknown[])=>{ let n=0; for(const v of values){if(!nat(v)||!Number.isSafeInteger(n+v)) throw new Error('local_first_weekly_model_refused'); n+=v;}return n; };
const COLUMNS:Record<keyof LocalSnapshot,string>={
  businesses:'id name enabled',configs:'id business_id revision config_json source_commit created_at',keywords:'id config_id term series_key',grid_points:'config_id point_index row_index column_index latitude longitude',
  schedules:'business_id active_config_id timezone next_slot next_due_at',monthly_budgets:'month cap_microusd policy_revision',spending_phases:'id cumulative_cap_microusd enabled',
  scans:'id business_id config_id schedule_slot scheduled_at budget_month spend_phase expected_jobs unit_reservation_microusd reserved_microusd state created_at deadline_at finished_at',
  jobs:'id scan_id config_id keyword_id point_index state claim_token lease_until last_enqueued_at started_at finished_at paid_attempts outcome rank observed_at provider_task_id provider_cost_microusd error_code',
  scan_summaries:'scan_id keyword_id expected_count measured_count rank_score_sum top3_count top10_count finalized_at',recovery_control:'id active recovery_id blocked_before checkpoint_digest updated_at',
  recovery_reservations:'recovery_id kind group_key amount_microusd captured_at',recovery_evidence:'recovery_id job_id scan_id prior_state started_at provider_task_id review_state',recovery_slots:'business_id schedule_slot recovery_id',
  operational_control:'id scans_paused reason updated_at',audit_events:'id event_type subject_id created_at details_json',
};
function checkRelationalIntegrity(s: LocalSnapshot) {
  // Compare direct SQLite facts, not a caller's integrity boolean. Retained
  // recovery rows intentionally have no FK to historical deleted job rows.
  const unique=(table:keyof LocalSnapshot,...keys:string[])=>{
    const values=s[table].map(r=>keys.map(k=>r[k]));
    fail(values.every(v=>v.every(x=>x!==null))&&new Set(values.map(v=>JSON.stringify(v))).size===values.length);
  };
  const keys:Partial<Record<keyof LocalSnapshot,string[][]>>={
    businesses:[['id']],configs:[['id'],['business_id','revision']],keywords:[['id'],['config_id','term']],grid_points:[['config_id','point_index']],
    schedules:[['business_id']],monthly_budgets:[['month']],spending_phases:[['id']],scans:[['id'],['business_id','schedule_slot']],
    jobs:[['id'],['scan_id','keyword_id','point_index']],scan_summaries:[['scan_id','keyword_id']],recovery_control:[['id']],
    recovery_reservations:[['recovery_id','kind','group_key']],recovery_evidence:[['recovery_id','job_id']],recovery_slots:[['business_id','schedule_slot']],
    operational_control:[['id']],audit_events:[['id']],
  };
  for(const table of TABLES)for(const k of keys[table]??[])unique(table,...k);
  const exists=(table:keyof LocalSnapshot,field:string,value:unknown)=>s[table].some(r=>r[field]===value);
  const config=(id:unknown,business:unknown)=>s.configs.some(c=>c.id===id&&c.business_id===business);
  const rowConfig=(id:unknown)=>s.configs.find(c=>c.id===id);
  fail(s.businesses.every(b=>typeof b.id==='string'&&b.id.length>0&&typeof b.name==='string'&&(b.enabled===0||b.enabled===1))&&
    s.configs.every(c=>typeof c.id==='string'&&c.id.length>0&&nat(c.revision)&&c.revision>0&&exists('businesses','id',c.business_id)&&typeof c.config_json==='string')&&
    s.keywords.every(k=>typeof k.id==='string'&&k.id.length>0&&exists('configs','id',k.config_id)&&typeof k.term==='string'&&k.term.length>=1&&k.term.length<=100)&&
    s.grid_points.every(p=>exists('configs','id',p.config_id)&&nat(p.point_index)&&p.point_index<=80&&typeof p.latitude==='number'&&Math.abs(p.latitude)<=85&&typeof p.longitude==='number'&&Math.abs(p.longitude)<=180)&&
    s.schedules.every(q=>config(q.active_config_id,q.business_id)));
  // Schema permits aged job and summary deletion. Never require all old job
  // detail to survive; no extra or orphan detail, and the chosen calibration
  // separately requires all three original terminal rows.
  for(const scan of s.scans){
    fail(typeof scan.id==='string'&&scan.id.length>0&&config(scan.config_id,scan.business_id)&&exists('monthly_budgets','month',scan.budget_month)&&exists('spending_phases','id',scan.spend_phase)&&
      nat(scan.expected_jobs)&&scan.expected_jobs>=1&&scan.expected_jobs<=245&&nat(scan.unit_reservation_microusd)&&scan.unit_reservation_microusd>0&&nat(scan.reserved_microusd)&&scan.reserved_microusd===scan.expected_jobs*scan.unit_reservation_microusd&&
      nat(scan.scheduled_at)&&nat(scan.deadline_at)&&scan.deadline_at>scan.scheduled_at&&s.jobs.filter(j=>j.scan_id===scan.id).length<=scan.expected_jobs&&
      scan.expected_jobs===s.keywords.filter(k=>k.config_id===scan.config_id).length*s.grid_points.filter(p=>p.config_id===scan.config_id).length);
  }
  for(const job of s.jobs){
    fail(typeof job.id==='string'&&job.id.length>0&&Boolean(rowConfig(job.config_id))&&s.scans.some(scan=>scan.id===job.scan_id&&scan.config_id===job.config_id)&&s.keywords.some(k=>k.id===job.keyword_id&&k.config_id===job.config_id)&&s.grid_points.some(p=>p.config_id===job.config_id&&p.point_index===job.point_index)&&
      (job.paid_attempts===0||job.paid_attempts===1)&&['pending','claimed','request_started','succeeded','failed','unknown','cancelled'].includes(String(job.state))&&
      (job.state!=='pending'&&job.state!=='claimed'||job.paid_attempts===0)&&
      (job.state!=='request_started'&&job.state!=='unknown'||job.paid_attempts===1&&nat(job.started_at))&&
      (job.provider_cost_microusd===null||nat(job.provider_cost_microusd)));
    if(job.state==='succeeded')fail(job.paid_attempts===1&&nat(job.observed_at)&&(job.outcome==='ranked'&&nat(job.rank)&&job.rank>=1&&job.rank<=20||job.outcome==='not_found'&&job.rank===null));
    else fail(job.outcome===null&&job.rank===null);
  }
  for(const summary of s.scan_summaries){
    const scan=s.scans.find(r=>r.id===summary.scan_id);
    fail(scan&&s.keywords.some(k=>k.id===summary.keyword_id&&k.config_id===scan.config_id)&&nat(summary.expected_count)&&summary.expected_count>0&&nat(summary.measured_count)&&summary.measured_count<=summary.expected_count&&nat(summary.rank_score_sum)&&nat(summary.top3_count)&&nat(summary.top10_count)&&summary.top3_count<=summary.top10_count&&summary.top10_count<=summary.measured_count);
  }
  // JSON columns in the actual schema are validated, not merely strings.
  for(const value of [...s.configs.map(c=>c.config_json),...s.audit_events.map(a=>a.details_json)]){
    fail(typeof value==='string');try{JSON.parse(value);}catch{fail(false);}
  }
}
function checkSnapshot(s: LocalSnapshot) {
  if (!s || !exact(s,TABLES) || !TABLES.every(t=>Array.isArray(s[t])&&s[t].every(row=>row!==null&&typeof row==='object'&&!Array.isArray(row)&&exact(row,COLUMNS[t].split(' '))&&Object.values(row).every(v=>v===null||typeof v==='string'||(typeof v==='number'&&Number.isFinite(v)&&!Object.is(v,-0)))))) throw new Error('local_first_weekly_model_refused');
  checkRelationalIntegrity(s);
}
/** Pure comparison against two snapshots of an invented local DB. Returned rows
 * describe a paused intermediate model, never a command or authority. Real
 * native private source, owner review, external pauses and provider limits are
 * not verified here; the supplied hard-off flag is explicitly just a premise. */
export async function modelFirstWeeklyPaused(input: { request: LocalRequest; before: LocalSnapshot; current: LocalSnapshot }) {
  fail(input&&exact(input,['request','before','current']));
  const {request,before,current}=structuredClone(input);
  checkSnapshot(before);checkSnapshot(current);
  if (!request || !exact(request,['configId','sourceCommit','now','suppliedWorkerHardOff']) || request.suppliedWorkerHardOff!==true || !nat(request.now) || request.now===0 || !/^[a-f0-9]{40}$/.test(request.sourceCommit)) throw new Error('local_first_weekly_model_refused');
  const approved=validateConfig(pilot), cfg=before.configs.find(c=>c.id===request.configId);
  if (!cfg || !nat(cfg.revision) || cfg.revision===0 || !nat(cfg.created_at) || cfg.created_at>request.now || cfg.source_commit!==request.sourceCommit || cfg.business_id!==approved.business.id || typeof cfg.config_json!=='string') throw new Error('local_first_weekly_model_refused');
  const prepared=await prepareConfig(approved,{id:request.configId,revision:cfg.revision,sourceCommit:request.sourceCommit,createdAt:cfg.created_at});
  const expectedKeywords=prepared.keywords.map(k=>({id:k.id,config_id:prepared.id,term:k.term,series_key:k.seriesKey}));
  const expectedPoints=prepared.points.map(p=>({config_id:prepared.id,point_index:p.pointIndex,row_index:p.row,column_index:p.column,latitude:p.latitude,longitude:p.longitude}));
  fail(cfg.config_json===JSON.stringify(prepared.config)&&prepared.expectedJobs===245&&same(rows(before.keywords.filter(k=>k.config_id===prepared.id)),rows(expectedKeywords))&&same(rows(before.grid_points.filter(p=>p.config_id===prepared.id)),rows(expectedPoints)));
  fail(same(before.businesses,[{id:approved.business.id,name:approved.business.name,enabled:0}])&&before.configs.every(c=>c.business_id===approved.business.id));
  const slot=nextWeeklySlot(request.now), month=slot.slot.slice(0,7), day=Math.floor(slot.dueAt/86400)*86400;
  fail(before.operational_control.length===1&&before.operational_control[0]?.id===1&&before.operational_control[0]?.scans_paused===1&&before.recovery_control.length===1&&before.recovery_control[0]?.id===1&&before.recovery_control[0]?.active===0&&nat(before.recovery_control[0]?.blocked_before)&&Number(before.recovery_control[0]?.blocked_before)<request.now);
  fail(before.schedules.length===0&&before.jobs.every(j=>['succeeded','failed','cancelled'].includes(String(j.state))&&(j.paid_attempts===0||(j.paid_attempts===1&&nat(j.started_at)&&j.started_at<=request.now)))&&before.scans.every(s=>['complete','partial','cancelled'].includes(String(s.state))&&s.spend_phase==='development'&&s.business_id===approved.business.id&&nat(s.expected_jobs)&&s.expected_jobs>0&&s.expected_jobs<=245&&s.unit_reservation_microusd===2500&&s.reserved_microusd===s.expected_jobs*2500)&&before.recovery_evidence.every(r=>r.review_state==='reviewed_known'&&nat(r.started_at)&&r.started_at<=request.now));
  // A successful three-point calibration-shaped history is a necessary local
  // prerequisite only, never evidence of geographic, cost or owner acceptance.
  const calibration=before.scans.filter(s=>s.business_id===approved.business.id&&typeof s.schedule_slot==='string'&&/^manual:[a-z0-9][a-z0-9-]{0,31}$/.test(s.schedule_slot)&&s.expected_jobs===3&&s.unit_reservation_microusd===2500&&s.reserved_microusd===7500&&s.state==='complete');
  fail(calibration.length===1);
  const calibrationJobs=before.jobs.filter(j=>j.scan_id===calibration[0]?.id);
  fail(calibrationJobs.length===3&&new Set(calibrationJobs.map(j=>j.id)).size===3&&new Set(calibrationJobs.map(j=>j.point_index)).size===3&&calibrationJobs.every(j=>j.config_id===calibration[0]?.config_id&&j.state==='succeeded'&&j.paid_attempts===1&&nat(j.started_at)&&j.started_at<day));
  fail(!before.recovery_slots.some(s=>s.business_id===approved.business.id&&s.schedule_slot===slot.slot)&&!before.scans.some(s=>s.business_id===approved.business.id&&s.schedule_slot===slot.slot)&&!before.audit_events.some(a=>a.id===ID||a.event_type===event));
  const dev=before.spending_phases.find(p=>p.id==='development'), prod=before.spending_phases.find(p=>p.id==='production');
  fail(before.spending_phases.length===2&&dev?.enabled===1&&nat(dev.cumulative_cap_microusd)&&dev.cumulative_cap_microusd<=DEVELOPMENT_CAP_MICROUSD&&prod?.enabled===0&&prod.cumulative_cap_microusd===null);
  fail(before.recovery_reservations.every(r=>nat(r.amount_microusd)&&(r.kind==='phase'&&['development','production'].includes(String(r.group_key))||r.kind==='month'&&typeof r.group_key==='string'&&/^\d{4}-(0[1-9]|1[0-2])$/.test(r.group_key))));
  const held=(kind:string,key:string)=>before.recovery_reservations.filter(r=>r.kind===kind&&r.group_key===key).map(r=>r.amount_microusd);
  fail(total([...before.scans.map(s=>s.reserved_microusd),...held('phase','development')])<=Number(dev?.cumulative_cap_microusd)&&total(held('phase','production'))===0);
  fail(before.monthly_budgets.every(m=>typeof m.month==='string'&&/^\d{4}-(0[1-9]|1[0-2])$/.test(m.month)&&nat(m.cap_microusd)&&m.cap_microusd<=APPLICATION_MONTHLY_CAP_MICROUSD)&&new Set(before.monthly_budgets.map(m=>m.month)).size===before.monthly_budgets.length);
  fail(before.scans.every(s=>before.monthly_budgets.some(m=>m.month===s.budget_month))&&before.recovery_reservations.filter(r=>r.kind==='month').every(r=>before.monthly_budgets.some(m=>m.month===r.group_key))&&before.monthly_budgets.every(m=>total([...before.scans.filter(s=>s.budget_month===m.month).map(s=>s.reserved_microusd),...held('month',String(m.month))])<=Number(m.cap_microusd)));
  const priorMonth=before.monthly_budgets.find(m=>m.month===month);
  const used=total([...before.scans.filter(s=>s.budget_month===month).map(s=>s.reserved_microusd),...held('month',month)]);
  fail(used+reservation<=Number(priorMonth?.cap_microusd??APPLICATION_MONTHLY_CAP_MICROUSD));
  const daily=new Set([...before.jobs.filter(j=>j.paid_attempts===1&&nat(j.started_at)&&j.started_at>=day&&j.started_at<day+86400).map(j=>j.id),...before.recovery_evidence.filter(r=>nat(r.started_at)&&r.started_at>=day&&r.started_at<day+86400).map(r=>r.job_id)]);
  fail(daily.size+245<=MAX_DAILY_PAID_ATTEMPTS);
  const next=structuredClone(before);
  // Hypothetical local D1 preparation only. The business remains disabled and both stops remain
  // asserted in the modeled premises; monthly rows, reservations, jobs, caps and ledgers are untouched.
  next.spending_phases=next.spending_phases.map(p=>({...p,enabled:p.id==='production'?1:0}));
  next.schedules=[{business_id:approved.business.id,active_config_id:prepared.id,timezone:'Pacific/Auckland',next_slot:slot.slot,next_due_at:slot.dueAt}];
  next.audit_events.push({id:ID,event_type:event,subject_id:approved.business.id,created_at:request.now,details_json:JSON.stringify({schemaVersion:1,disposition:'local_model_only',configId:prepared.id,sourceCommit:request.sourceCommit,slot:slot.slot,dueAt:slot.dueAt,jobs:245,applicationMonthlyCapMicrousd:APPLICATION_MONTHLY_CAP_MICROUSD,reservationPerJobMicrousd:2500,dailyPaidAttemptCap:MAX_DAILY_PAID_ATTEMPTS,collectionPaused:true,authority:false})});
  fail(equivalent(current,before)||equivalent(current,next));
  return {disposition:'local_model_only' as const, authority:false as const, externalEvidence:'not_evaluated' as const, replay:equivalent(current,next), next};
}
