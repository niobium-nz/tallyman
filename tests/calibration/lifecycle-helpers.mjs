// Synthetic API plus real SQLite. The verifier seam is never available through the CLI.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync,readdirSync } from 'node:fs';
import { writeFile,readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setupCalibrationPreflight,calibrationHeadroom,calibrationProvider } from './helpers.mjs';
import { prepareCalibration } from '../../scripts/calibration/control.mjs';
import { startCalibration } from '../../scripts/calibration/start.mjs';
import { authorizeCalibration,syncCalibrationSecret } from '../../scripts/calibration/handoff.mjs';

export async function setupCalibrationLifecycle(t,{ prepared=false,authorized=false,synced=false,active=false }={}) {
  const f = await setupCalibrationPreflight(t,{ realMigrations:true }), {remote,env}=f;
  const db = new DatabaseSync(':memory:'); t.after(()=>db.close());
  for(const file of readdirSync('migrations').filter(name=>name.endsWith('.sql')).sort()) db.exec(readFileSync(`migrations/${file}`,'utf8'));
  db.prepare('INSERT INTO audit_events VALUES(?,?,?,?,?)').run(f.source.id,f.source.event_type,f.source.subject_id,f.source.created_at,f.source.details_json);
  remote.writes=[]; remote.secretReads=0; remote.gatePassed=true; let version=1;
  const credential=Buffer.from('SYNTHETIC-LOGIN:SYNTHETIC-PASSWORD').toString('base64');
  Object.defineProperty(env,'DATAFORSEO_APIKEY_BASE64',{enumerable:true,configurable:true,get(){remote.secretReads++;return credential;}});
  const changedVersion=()=>{ remote.latest=remote.version=`00000000-0000-4000-8000-${String(++version).padStart(12,'0')}`; };
  const before=async kind=>{ await remote.beforeMutation?.(kind); remote.writes.push(kind); };
  const after=async kind=>{ remote.now++; await remote.afterMutation?.(kind); if(remote.ambiguous===kind) throw new Error('SYNTHETIC private accepted response lost'); };
  const rowResult=statement=>({success:true,results:JSON.parse(JSON.stringify(db.prepare(statement.sql).all(...(statement.params??[]))))});
  const api={...f.api,async write(method,path,body){
    if(method==='POST' && path.endsWith('/query')) {
      if(body.batch) {
        const marker=body.batch.find(row=>row.sql.startsWith('INSERT INTO audit_events'));
        const kind=marker?.sql.includes("'calibration_approved'")?'prepare':marker?.params?.[1] ?? 'd1-batch';
        await before(kind); db.exec('BEGIN IMMEDIATE'); let results;
        try{results=body.batch.map(rowResult);db.exec('COMMIT');}catch(error){db.exec('ROLLBACK');throw error;}
        await after(kind); return results;
      }
      if(/^(SELECT|WITH)\b/.test(body.sql.trim())) return [rowResult(body)];
      await before('d1-update');const result=rowResult(body);await after('d1-update');return[result];
    }
    if(method==='PUT' && path.endsWith('/secrets')) {
      assert.equal(db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused,1);
      assert.equal(body.name,'DATAFORSEO_APIKEY_BASE64');assert.equal(body.type,'secret_text');assert.equal(body.text,credential);
      await before('secret');remote.bindings=remote.bindings.filter(row=>row.name!==body.name);
      remote.bindings.push({name:body.name,type:'secret_text'});changedVersion();await after('secret');return{name:body.name,type:'secret_text'};
    }
    if(method==='PATCH' && path.endsWith('/settings')) {
      const changes=JSON.parse(await body.get('settings').text()).bindings;
      const enabled=changes.find(row=>row.name==='SCANS_ENABLED')?.text;
      assert.ok(['true','false'].includes(enabled));const kind=enabled==='true'?'enable-worker':'disable-worker';
      await before(kind);
      remote.bindings=changes.map(row=>row.type==='inherit'?remote.bindings.find(old=>old.name===row.name):row);
      changedVersion();await after(kind);return{};
    }
    if(method==='PUT' && path.endsWith('/schedules')) {
      assert.ok(body.length===0||body.length===1&&body[0].cron==='*/15 * * * *');
      const kind=body.length?'install-cron':'remove-cron';await before(kind);remote.schedules=structuredClone(body);await after(kind);return{};
    }
    assert.fail(`Unexpected synthetic mutation ${method} ${path}`);
  }};
  const requestFile=join(f.dir,'request.json'),headroomFile=join(f.dir,'headroom.json'),providerProofFile=join(f.dir,'provider-proof.json'),
    providerReviewFile=join(f.dir,'provider-review.json'),evidenceFile=join(f.dir,'synthetic-evidence.json');
  const p=calibrationProvider({now:remote.now,approvalId:f.request.approvalId});
  for(const [file,value] of [[requestFile,f.request],[headroomFile,calibrationHeadroom(remote.now)],[providerProofFile,p.proof],
    [providerReviewFile,p.review],[evidenceFile,{origin:'synthetic_test'}]]) await writeFile(file,JSON.stringify(value),{mode:0o600});
  const options={...f.options,api,requestFile,headroomFile,providerProofFile,providerReviewFile,evidenceFile,
    outputDir:join(f.dir,'prepare'),verifyGateEvidence:async input=>{
      assert.equal(input.commit,f.request.release.commit);assert.equal(input.artifactDir,f.artifactDir);
      return{release:f.release,report:{public:{status:remote.gatePassed?'passed':'failed'}},evidenceSha256:'e'.repeat(64)};
    }};
  const preparedFile=join(options.outputDir,'result.json');
  const authorizeOptions={...options,preparedFile,outputDir:join(f.dir,'authorize'),quiescenceVerified:true};
  const syncOptions={...options,outputDir:join(f.dir,'sync'),approvalId:f.request.approvalId,
    sourceRelease:{runId:f.request.release.runId,runAttempt:f.request.release.runAttempt},
    workflow:{commit:f.request.release.commit,runId:'67890',runAttempt:'1'}};
  const startOptions={...options,preparedFile,outputDir:join(f.dir,'start'),quiescenceVerified:true};
  const stopOptions={...options,preparedFile,outputDir:join(f.dir,'stop')};
  const result={...f,db,api,remote,env,credential,options,preparedFile,authorizeOptions,syncOptions,startOptions,stopOptions,
    read:(name,phase='prepare')=>readFile(join(f.dir,phase,name),'utf8').then(JSON.parse)};
  if(prepared||authorized||synced||active) result.prepared=await prepareCalibration(options);
  if(authorized||synced||active) result.authorized=await authorizeCalibration(authorizeOptions);
  if(synced||active) result.synced=await syncCalibrationSecret(syncOptions);
  if(active) result.active=await startCalibration(startOptions);
  return result;
}
