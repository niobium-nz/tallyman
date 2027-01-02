// Retrospective content-address association for two established raw roles only.
// No writer, default network, historical presence, semantics or gate authority.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {isVerifiedRetainedCustody} from './original-custody-rehydrate.mjs';
import {isVerifiedRetainedPreclaimStorage,isVerifiedHistoricalPreclaimAssociation,readRetainedPreclaimRecord,readHistoricalPreclaimRecord} from './retained-preclaim-storage.mjs';
import {createLargeEvidenceStore,LARGE_LIMITS} from './evidence-assets.mjs';
import {gateError} from './private-files.mjs';
const BASE='https://api.github.com/repos/niobium-nz/tallyman.evidence';
const roles=Object.freeze(['firstRaw','secondRaw']);
const fail=x=>{if(!x)gateError('retained_preclaim_telemetry_unverified');};
const id=v=>Number.isSafeInteger(v)&&v>0;
const count=v=>Number.isSafeInteger(v)&&v>=0&&!Object.is(v,-0);
// GitHub's documented release-asset download_count is observational and our
// reads can change it. Preserve presence and every other field verbatim.
const inventoryWithoutCountValue=rows=>rows.map(row=>Object.hasOwn(row,'download_count')?{...row,download_count:0}:row);
const hex=(v,n)=>typeof v==='string'&&v.length===n&&/^[a-f0-9]+$(?![\s\S])/.test(v);
const hash=b=>createHash('sha256').update(b).digest('hex');
const exact=(v,k)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const freeze=v=>{if(v&&typeof v==='object'&&!Object.isFrozen(v)){for(const x of Object.values(v))freeze(x);Object.freeze(v);}return v;};
const verified=new WeakMap();
export const isVerifiedRetainedPreclaimTelemetry=v=>verified.has(v);
function decode(bytes){
 const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes),v=JSON.parse(text);
 const tokens=text.match(/"(?:[^"\\]|\\.)*"|[{}\[\]:,]|[^\s{}\[\]:,"]+/gs)??[];let i=0;
 function value(depth){
  fail(depth<=24&&i<tokens.length);const t=tokens[i++];
  if(t==='{'){const seen=new Set();if(tokens[i]==='}'){i++;return;}for(;;){const k=JSON.parse(tokens[i++]);fail(typeof k==='string'&&!seen.has(k));seen.add(k);fail(tokens[i++]===':');value(depth+1);if(tokens[i]==='}'){i++;return;}fail(tokens[i++]===',');}}
  else if(t==='['){if(tokens[i]===']'){i++;return;}for(;;){value(depth+1);if(tokens[i]===']'){i++;return;}fail(tokens[i++]===',');}}
 }
 value(0);fail(i===tokens.length);return v;
}
export async function associateRetainedPreclaimTelemetry({custody,preclaim,evidenceToken,evidenceFetch,...extra}={}){
 try{
  const current=isVerifiedRetainedPreclaimStorage(preclaim),historical=isVerifiedHistoricalPreclaimAssociation(preclaim);
  fail(Object.keys(extra).length===0&&isVerifiedRetainedCustody(custody)&&current!==historical&&
   preclaim.targetDigest===custody.targetDigest&&same(preclaim.privateIdentity,custody.privateIdentity)&&same(preclaim.custodyResultReceipt,custody.resultReceipt)&&
   hex(preclaim.privateMain,40)&&typeof evidenceToken==='string'&&evidenceToken.length>0&&evidenceToken.length<=4096&&evidenceToken.trim()===evidenceToken&&!/[\u0000-\u001f\u007f]/.test(evidenceToken)&&typeof evidenceFetch==='function');
  const result=current?preclaim.resultReceipt:preclaim.preclaimResultReceipt;
  if(current)fail(result.commit===preclaim.privateMain);
  const q=(current?readRetainedPreclaimRecord:readHistoricalPreclaimRecord)(preclaim,'quiescence');
  fail(q.receipt.sha256===preclaim.digests.quiescence&&hash(q.bytes)===q.receipt.sha256);
  const projected=decode(q.bytes);
  // Read the already verified retained headroom record from the same in-memory
  // brand, with no new fetch/association. V2 no longer asserts a fixed set of
  // known quota proof slots. Preserve the historical v1 categorical count.
  const h=(current?readRetainedPreclaimRecord:readHistoricalPreclaimRecord)(preclaim,'headroom');
  fail(h.receipt.sha256===preclaim.digests.headroom&&hash(h.bytes)===h.receipt.sha256);
  const capacity=decode(h.bytes);
  fail([1,2].includes(capacity.schemaVersion));
  const digests=roles.map(role=>projected[role+'Digest']);
  fail(digests.every(d=>hex(d,64))&&digests[0]!==digests[1]);
  const scope='cohort-'+custody.targetDigest.slice(0,32),identity=custody.privateIdentity,anchor=custody.privateArchiveReceipt;
  fail(exact(anchor,['repositoryId','ownerId','releaseId','tag','targetCommit','assetId','name','size','sha256'])&&
   anchor.repositoryId===identity.repositoryId&&anchor.ownerId===identity.ownerId&&anchor.tag==='tallyman-evidence-v1-'+scope&&
   anchor.targetCommit===custody.intentReceipt.commit&&anchor.name==='sealed-release.bin'&&id(anchor.releaseId)&&id(anchor.assetId));
  const get=async suffix=>{
   const u=BASE+suffix,r=await evidenceFetch(u,{method:'GET',redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store',signal:AbortSignal.timeout(15000),
    headers:{Authorization:'Bearer '+evidenceToken,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'}});
   fail(r.status===200&&r.redirected===false&&(!r.url||r.url===u)&&!r.headers.has('link')&&r.body);
   const chunks=[];let size=0;for await(const chunk of r.body){size+=chunk.length;fail(size<=1024**2);chunks.push(Buffer.from(chunk));}
   return decode(Buffer.concat(chunks));
  };
  const pinned=async()=>{
   const repo=await get(''),branch=await get('/branches/main');
   fail(repo?.full_name==='niobium-nz/tallyman.evidence'&&repo.name==='tallyman.evidence'&&repo.id===identity.repositoryId&&repo.owner?.id===identity.ownerId&&
    repo.owner.login==='niobium-nz'&&repo.owner.type==='User'&&repo.private===true&&repo.visibility==='private'&&repo.default_branch==='main'&&repo.fork===false&&repo.archived===false&&repo.disabled===false&&
    branch?.name==='main'&&branch.commit?.sha===preclaim.privateMain);
  };
  const inventory=async()=>{
   await pinned();const rows=await get('/releases/'+anchor.releaseId+'/assets?per_page=100');
   fail(Array.isArray(rows)&&rows.length<100&&rows.every(x=>id(x?.id)&&typeof x.name==='string'&&(!Object.hasOwn(x,'download_count')||count(x.download_count)))&&new Set(rows.map(x=>x.id)).size===rows.length&&new Set(rows.map(x=>x.name)).size===rows.length);
   await pinned();return rows;
  };
  const initial=await inventory(),store=createLargeEvidenceStore({token:evidenceToken,fetcher:evidenceFetch,expectedIdentity:identity}),records=new Map(),out=[];
  const archive=initial.find(x=>x.name===anchor.name);
  fail(archive?.id===anchor.assetId&&archive.size===anchor.size&&archive.digest==='sha256:'+anchor.sha256&&archive.state==='uploaded'&&archive.content_type==='application/octet-stream'&&archive.url===BASE+'/releases/assets/'+anchor.assetId&&archive.uploader?.id===identity.ownerId&&archive.uploader?.login==='niobium-nz');
  const planned=roles.map((role,i)=>{
   const sha256=digests[i],name='telemetry-'+sha256+'.bin',asset=initial.find(x=>x.name===name);
   fail(id(asset?.id)&&asset.id!==anchor.assetId&&id(asset.size)&&asset.size<=LARGE_LIMITS.telemetry&&asset.digest==='sha256:'+sha256&&asset.state==='uploaded'&&asset.content_type==='application/octet-stream'&&
    asset.url===BASE+'/releases/assets/'+asset.id&&asset.uploader?.id===identity.ownerId&&asset.uploader?.login==='niobium-nz');
   const receipt={repositoryId:identity.repositoryId,ownerId:identity.ownerId,releaseId:anchor.releaseId,tag:anchor.tag,targetCommit:anchor.targetCommit,assetId:asset.id,name,size:asset.size,sha256};
   return {role,receipt};
  });
  fail(planned[0].receipt.assetId!==planned[1].receipt.assetId);
  for(const {role,receipt} of planned){
   const {sha256}=receipt;await pinned();
   const bytes=await store.get(scope,'telemetry',sha256,receipt);
   fail(Buffer.isBuffer(bytes)&&bytes.length===receipt.size&&hash(bytes)===sha256);
   await pinned();records.set(role,{receipt,bytes:Buffer.from(bytes)});out.push({role,receipt:structuredClone(receipt)});
  }
  fail(out[0].receipt.assetId!==out[1].receipt.assetId&&same(inventoryWithoutCountValue(await inventory()),inventoryWithoutCountValue(initial)));
  const value=freeze({disposition:'retrospective_preclaim_two_raw_telemetry_bytes_only',targetDigest:custody.targetDigest,privateIdentity:structuredClone(identity),privateMain:preclaim.privateMain,
   custodyResultReceipt:structuredClone(custody.resultReceipt),preclaimResultReceipt:structuredClone(result),quiescenceReceipt:structuredClone(q.receipt),preclaimAssociation:current?'current_tip_storage':'historical_metadata',
   roles:out,otherRoleSlots:capacity.schemaVersion===1?'unresolved_20':'unresolved_risk_managed',historicalAssetPresence:'not_evaluated',assetImmutability:'not_evaluated',rawSemantics:'not_evaluated',ownerReview:'not_evaluated',headroom:'not_qualified',quiescence:'not_evaluated',effectAuthority:false});
  verified.set(value,records);return value;
 }catch{gateError('retained_preclaim_telemetry_unverified');}
}
export function readRetainedPreclaimTelemetryRole(value,role){
 const record=verified.get(value)?.get(role);fail(record&&roles.includes(role));return {receipt:structuredClone(record.receipt),bytes:Buffer.from(record.bytes)};
}
