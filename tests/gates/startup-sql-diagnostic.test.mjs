import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {startupDiagnosticQuery,deriveStartupSqlDiagnostic} from '../../scripts/gates/startup-sql-diagnostic.mjs';
const input={accountId:'a'.repeat(32),workerName:'tallyman-staging',versionId:'fictional-version-123',from:'2026-12-30T00:00:00Z',to:'2026-12-30T00:10:00Z'};
const query=startupDiagnosticQuery(input);
const meta=[['timestampUnixSeconds','UInt32'],['scriptName','String'],['scriptVersion','String'],['invocationType','String'],['startupCpuTimeUs','UInt32'],['cpuTimeUs','UInt32'],['wallTimeUs','UInt64'],['sampleInterval','Int64'],['status','String'],['isPreview','UInt8']].map(([name,type])=>({name,type}));
const row=()=>({timestampUnixSeconds:Date.parse('2026-12-30T00:05:00Z')/1000,scriptName:input.workerName,scriptVersion:input.versionId,invocationType:'fetch',startupCpuTimeUs:16951,cpuTimeUs:13797,wallTimeUs:'18446744073709551615',sampleInterval:'1',status:'success',isPreview:0});
const sample=(rows=[row()])=>({meta:structuredClone(meta),data:rows,rows:rows.length,rows_before_limit_at_least:rows.length,statistics:{elapsed_ms:1,rows_read:100,bytes_read:1000,abr_multiplier:1}});
function run(e=sample(),overrides={}){const responseBytes=Buffer.isBuffer(e)?e:Buffer.from(JSON.stringify(e));return deriveStartupSqlDiagnostic({query,responseBytes,responseSha256:createHash('sha256').update(responseBytes).digest('hex'),...overrides});}
test('fixed bounded descriptor parameterizes exact stage version and uses inclusive documented range, no execution',()=>{
 assert.equal(query.path,'/accounts/'+input.accountId+'/analytics/sql');
 assert.deepEqual(query.body.params,[input.workerName,input.versionId,'fetch']);assert.deepEqual(query.body.time_range,{start:input.from,end:input.to});
 assert.match(query.body.query,/^SELECT toUnixTimestamp\(timestamp\) AS timestampUnixSeconds, /);
 assert.match(query.body.query,/WHERE scriptName = \$1 AND scriptVersion = \$2 AND invocationType = \$3 AND isPreview = 0 ORDER BY timestamp ASC LIMIT 101 FORMAT JSON$/);
 for(const bad of [{workerName:'tallyman-production'},{accountId:'../other'},{from:'2026-02-30T00:00:00Z'},{to:'2026-12-30T01:00:01Z'},{from:'1969-12-31T23:59:59Z',to:'1970-01-01T00:00:00Z'},{from:'2106-02-07T06:28:15Z',to:'2106-02-07T06:28:16Z'},{versionId:"a';select"},{anything:true}])assert.throws(()=>startupDiagnosticQuery({...input,...bad}));
});
test('all identical rows, positive startup, exact high CPU, failures and threshold boundary separately retained',()=>{
 const rows=[row(),row(),{...row(),startupCpuTimeUs:0,cpuTimeUs:10000,status:'exceededCpu'},{...row(),startupCpuTimeUs:1,cpuTimeUs:9999,status:'unknown_future'}];
 const p=run(sample(rows));assert.deepEqual(p.rows,rows);assert.equal(p.positiveStartup,3);assert.equal(p.cpuOver10ms,2);assert.equal(p.cpuAtOrOver10ms,3);assert.equal(p.startupOver10ms,2);assert.equal(p.nonSuccess,2);
 assert.equal(p.gateAdmission,false);assert.equal(p.effectAuthority,false);assert.equal(p.coverage,'not_evaluated');assert.equal(p.requestCorrelation,'unavailable');assert.ok(Object.isFrozen(p.rows[0]));
});
test('zero returned rows only diagnostic; tied timestamps retained without fabricated unique identity',()=>{const p=run(sample([]));assert.equal(p.observedRows,0);assert.equal(p.coverage,'not_evaluated');assert.equal(p.gateAdmission,false);});
test('malformed typed schema, conflicting rows, explicit clipping/sampling and errors refuse',()=>{
 for(const mutate of [e=>e.meta[0].type='DateTime',e=>e.meta[0].name='timestamp',e=>e.meta[0].type='DateTime64',e=>e.meta.reverse(),e=>e.rows=2,e=>e.rows_before_limit_at_least=2,e=>e.statistics.abr_multiplier=2,e=>e.statistics.rows_read='100',e=>e.errors=[],e=>e.statistics.error='x',e=>e.data[0].sampleInterval='2',e=>e.data[0].sampleInterval=1,e=>e.data[0].isPreview=1]){const e=sample();mutate(e);assert.throws(()=>run(e));}
 assert.throws(()=>run(sample(Array.from({length:101},row))));
});
test('strict exact identity, status, integer bounds and UTC ordered window; no favorable selection',()=>{
 for(const change of [{scriptVersion:'other-version'},{scriptName:'unrelated'},{invocationType:'queue'},{timestampUnixSeconds:Date.parse('2026-12-30T00:10:01Z')/1000},{timestampUnixSeconds:'2026-12-30 00:05:00'},{timestampUnixSeconds:'2026-12-30T00:05:00Z'},{timestampUnixSeconds:String(row().timestampUnixSeconds)},{timestampUnixSeconds:-1},{timestampUnixSeconds:4294967296},{timestampUnixSeconds:row().timestampUnixSeconds+0.5},{cpuTimeUs:4294967296},{cpuTimeUs:1.1},{wallTimeUs:'18446744073709551616'},{wallTimeUs:'01'},{status:'bad status'},{requestId:'invented'}])assert.throws(()=>run(sample([{...row(),...change}])));
 assert.throws(()=>run(sample([row(),{...row(),timestampUnixSeconds:Date.parse('2026-12-30T00:04:59Z')/1000}])));
 assert.equal(run(sample([{...row(),timestampUnixSeconds:Date.parse(input.from)/1000},{...row(),timestampUnixSeconds:Date.parse(input.to)/1000}])).observedRows,2);
});
test('exact raw digest and descriptor binding, duplicate JSON keys and overlarge bytes refuse',()=>{
 assert.throws(()=>run(sample(),{responseSha256:'0'.repeat(64)}));assert.throws(()=>run(sample(),{query:{...query,path:'/other'}}));
 assert.throws(()=>run(Buffer.from(JSON.stringify(sample()).replace('"rows":1','"rows":0,"rows":1'))));
 assert.throws(()=>run(Buffer.alloc(1024**2+1,32)));
});
