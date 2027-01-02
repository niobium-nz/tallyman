// Shared original source identity check for supplied inventory/report
// verification. Fixed local manifest reads only, no default root, fetch,
// account observation, actual custody issuer or gate authority.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFile,lstat,realpath} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {isVerifiedRetainedCustody} from './original-custody-rehydrate.mjs';
import {validateManifest} from '../infra/reconcile.mjs';
import {gateError} from './private-files.mjs';
const exec=promisify(execFile);
const fail=(v,code='partial_headroom_unverified')=>{if(!v)gateError(code);};
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$(?![\s\S])/.test(v);
const childEnv=Object.freeze({PATH:process.env.PATH||'/usr/bin:/bin',LANG:'C',LC_ALL:'C',
 GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0',GIT_PROTOCOL_FROM_USER:'0',GIT_ALLOW_PROTOCOL:'',
 GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_OPTIONAL_LOCKS:'0'});
// Preserve existing explicit source categories; do not expose raw local
// filesystem exception paths from the reusable private boundary.
async function readSource(operation){
 try{return await operation();}catch{gateError('partial_headroom_source_unverified');}
}
export async function readOriginalD1IdentityProjection({custody,sourceRoot,...extra}={}){
 fail(isVerifiedRetainedCustody(custody),'partial_headroom_custody_required');
 fail(Object.keys(extra).length===0);
 fail(typeof sourceRoot==='string'&&sourceRoot.length>0);
 const root=resolve(sourceRoot);fail(await readSource(()=>realpath(root))===root);
 const git=async(args)=>{try{return (await exec('git',['-C',root,...args],{encoding:'buffer',timeout:15000,maxBuffer:262144,env:childEnv})).stdout;}catch{gateError('partial_headroom_source_unverified');}};
 fail((await git(['rev-parse','HEAD'])).toString().trim()===custody.source.commit,'partial_headroom_source_unverified');
 const states={};
 for(const env of ['staging','production']){
  const path='infra/environments/'+env+'.json',file=join(root,path),st=await readSource(()=>lstat(file));
  fail(st.isFile()&&!st.isSymbolicLink()&&st.size<=65536&&await readSource(()=>realpath(file))===file,'partial_headroom_source_unverified');
  const bytes=await readSource(()=>readFile(file)),tracked=await git(['cat-file','blob',custody.source.commit+':'+path]);
  fail(bytes.equals(tracked),'partial_headroom_source_unverified');
  try{states[env]=JSON.parse(bytes);}catch{gateError('partial_headroom_source_unverified');}
 }
 const {staging,production}=states;
 validateManifest(staging,'staging',production);validateManifest(production,'production',staging);
 fail(staging.ownership.workerCreated&&production.ownership.workerCreated&&uuid(staging.database.id)&&uuid(production.database.id)&&
  staging.database.id!==production.database.id&&staging.database.id===custody.target.databaseId&&
  staging.queue.id===custody.target.queueId&&staging.workerName===custody.target.workerName&&
  staging.ownership.marker===custody.target.ownershipMarker,'partial_headroom_source_unverified');
 // Project only the two exact checked coordinates required by these
 // supplied-value readers, not the original manifests or a proof brand.
 return Object.freeze({disposition:'original_d1_identity_projection_only',targetDigest:custody.targetDigest,
  sourceCommit:custody.source.commit,stagingDatabase:Object.freeze({id:staging.database.id,name:staging.database.name}),
  peerDatabase:Object.freeze({id:production.database.id,name:production.database.name})});
}
