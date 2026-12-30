// Bounded private diagnostic candidate. Never a transport, gate or authorization.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { gateError } from './private-files.mjs';

const check = v => { if (!v) gateError('startup_sql_diagnostic_unverified'); };
const exact = (v, keys) => v !== null && typeof v === 'object' && !Array.isArray(v) &&
  Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v,k));
const nat = v => Number.isSafeInteger(v) && v >= 0 && !Object.is(v,-0);
const uint32 = v => nat(v) && v <= 4294967295;
const decimal = v => typeof v === 'string' && /^(0|[1-9][0-9]{0,19})$(?![\s\S])/.test(v) && BigInt(v) <= 18446744073709551615n;
const sha = v => createHash('sha256').update(v).digest('hex');
const freeze = v => { if (v && typeof v === 'object') { Object.values(v).forEach(freeze); Object.freeze(v); } return v; };
const LIMIT = 101, WORKER = 'tallyman-staging';
const columns = [
 ['timestampUnixSeconds','UInt32'], ['scriptName','String'], ['scriptVersion','String'], ['invocationType','String'],
 ['startupCpuTimeUs','UInt32'], ['cpuTimeUs','UInt32'], ['wallTimeUs','UInt64'], ['sampleInterval','Int64'],
 ['status','String'], ['isPreview','UInt8'],
];
const fields = columns.map(([name]) => name);
const select = ['toUnixTimestamp(timestamp) AS timestampUnixSeconds', ...fields.slice(1)].join(', ');
const account = v => typeof v === 'string' && /^[a-f0-9]{32}$(?![\s\S])/.test(v);
const version = v => typeof v === 'string' && /^[A-Za-z0-9-]{8,128}$(?![\s\S])/.test(v);
const utc = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$(?![\s\S])/.test(v) &&
  Number.isFinite(Date.parse(v)) && new Date(Date.parse(v)).toISOString() === v.replace(/Z$/,'.000Z');


/** Fixed descriptor only, never executed here. Inclusive time_range uses
 * native DateTime seconds. Caller must independently prove ownership/version
 * and actual acquisition of this exact query and response. */
export function startupDiagnosticQuery({accountId,workerName,versionId,from,to,...extra}={}){
 check(Object.keys(extra).length===0&&account(accountId)&&workerName===WORKER&&version(versionId)&&utc(from)&&utc(to)&&
   uint32(Date.parse(from)/1000)&&uint32(Date.parse(to)/1000)&&
   Date.parse(to)>=Date.parse(from)&&Date.parse(to)-Date.parse(from)<=3600000);
 return freeze({accountId,workerName,versionId,from,to,
   path:'/accounts/'+accountId+'/analytics/sql',
   body:{query:`SELECT ${select} FROM events.workersInvocations WHERE scriptName = $1 AND scriptVersion = $2 AND invocationType = $3 AND isPreview = 0 ORDER BY timestamp ASC LIMIT ${LIMIT} FORMAT JSON`,
     params:[workerName,versionId,'fetch'],time_range:{start:from,end:to}}});
}

// JSON duplicate keys are ambiguous. Scan the already syntax-validated bounded
// JSON token stream, distinguishing object keys from value strings.
function noDuplicateKeys(text) {
 const tokens=text.match(/"(?:[^"\\]|\\.)*"|[{}\[\]:,]|[^\s{}\[\]:,"]+/gs)??[];
 let i=0;
 function value(depth){
  check(depth<=16&&i<tokens.length);
  const token=tokens[i++];
  if(token==='{'){
   const seen=new Set();
   if(tokens[i]==='}'){i++;return;}
   for(;;){
    const key=JSON.parse(tokens[i++]);check(typeof key==='string'&&!seen.has(key));seen.add(key);
    check(tokens[i++]===':');value(depth+1);
    if(tokens[i]==='}'){i++;break;}
    check(tokens[i++]===',');
   }
  }else if(token==='['){
   if(tokens[i]===']'){i++;return;}
   for(;;){value(depth+1);if(tokens[i]===']'){i++;break;}check(tokens[i++]===',');}
  }
 }
 value(0);check(i===tokens.length);
}

/** Re-derive a private receipt from exact supplied FORMAT JSON response
 * bytes. Query identity and byte hash are bindings, not acquisition proof. */
export function deriveStartupSqlDiagnostic({query,responseBytes,responseSha256,...extra}={}){
 check(Object.keys(extra).length===0&&query&&same(query,startupDiagnosticQuery({
   accountId:query.accountId,workerName:query.workerName,versionId:query.versionId,from:query.from,to:query.to}))&&
   Buffer.isBuffer(responseBytes)&&responseBytes.length>0&&responseBytes.length<=1024**2&&sha(responseBytes)===responseSha256);
 let envelope;
 try{const text=new TextDecoder('utf-8',{fatal:true}).decode(responseBytes);envelope=JSON.parse(text);noDuplicateKeys(text);}
 catch{gateError('startup_sql_diagnostic_unverified');}
 check(exact(envelope,['meta','data','rows','rows_before_limit_at_least','statistics'])&&
   same(envelope.meta,columns.map(([name,type])=>({name,type})))&&
   Array.isArray(envelope.data)&&nat(envelope.rows)&&envelope.rows===envelope.data.length&&envelope.rows<LIMIT&&
   envelope.rows_before_limit_at_least===envelope.rows);
 const s=envelope.statistics;
 check(exact(s,['elapsed_ms','rows_read','bytes_read','abr_multiplier'])&&nat(s.elapsed_ms)&&nat(s.rows_read)&&nat(s.bytes_read)&&s.abr_multiplier===1);
 let previous=-1, positiveStartup=0, cpuOver10ms=0, cpuAtOrOver10ms=0, startupOver10ms=0, nonSuccess=0;
 const rows=envelope.data.map(r=>{
  const t=r?.timestampUnixSeconds;
  check(exact(r,fields)&&uint32(t)&&t*1000>=Date.parse(query.from)&&t*1000<=Date.parse(query.to)&&t>=previous&&
    r.scriptName===query.workerName&&r.scriptVersion===query.versionId&&r.invocationType==='fetch'&&Object.is(r.isPreview,0)&&
    uint32(r.startupCpuTimeUs)&&uint32(r.cpuTimeUs)&&decimal(r.wallTimeUs)&&r.sampleInterval==='1'&&
    typeof r.status==='string'&&/^[A-Za-z0-9_-]{1,64}$(?![\s\S])/.test(r.status));
  previous=t;
  positiveStartup+=Number(r.startupCpuTimeUs>0);startupOver10ms+=Number(r.startupCpuTimeUs>10000);
  cpuOver10ms+=Number(r.cpuTimeUs>10000);cpuAtOrOver10ms+=Number(r.cpuTimeUs>=10000);
  nonSuccess+=Number(r.status!=='success');
  return {...r};
 });
 return freeze({schemaVersion:1,disposition:'startup_sql_diagnostic_only',query,rawSha256:responseSha256,rows,
   observedRows:rows.length,positiveStartup,nonSuccess,cpuOver10ms,cpuAtOrOver10ms,startupOver10ms,
   sampling:'adaptive_returned_rows_interval_one',coverage:'not_evaluated',requestCorrelation:'unavailable',
   actualColdJwtCorrelation:'not_evaluated',startupAndInvocationCpu:'separate',gateAdmission:false,effectAuthority:false});
}
