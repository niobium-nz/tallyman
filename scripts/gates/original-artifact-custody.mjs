// Local-only custody input: exact original raw ZIPs supplied by a separately
// reviewed acquisition. No HTTP, rebuilding, resealing, evidence storage or CLI.
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lstat, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { verifyArtifact, loadManifests } from '../release/artifact.mjs';
import { gateError } from './private-files.mjs';

const exec=promisify(execFile);
const here=fileURLToPath(new URL('./original-zip.py',import.meta.url));
const repository= fileURLToPath(new URL('../..',import.meta.url));
const childEnv=Object.freeze({PATH:process.env.PATH||'/usr/bin:/bin',LANG:'C',LC_ALL:'C',
  GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0',GIT_PROTOCOL_FROM_USER:'0',GIT_ALLOW_PROTOCOL:'',
  GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_OPTIONAL_LOCKS:'0'});
const check=(value,code)=>{if(!value)gateError(code);};
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const blobSha=bytes=>createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const identity=value=>typeof value==='string'&&/^[a-f0-9]{40}$(?![\s\S])/.test(value);
const positive=value=>Number.isSafeInteger(value)&&value>0;
const runId=value=>typeof value==='string'&&/^[1-9][0-9]{0,15}$/.test(value)&&positive(Number(value))&&String(Number(value))===value;
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));

function validateMetadata(artifact, kind, context) {
  const wf=artifact?.workflow_run;
  check(positive(artifact?.id)&&artifact.expired===false&&
    artifact.name===`tallyman-${kind}-${context.commit}-${context.runAttempt}`&&
    positive(artifact.size_in_bytes)&&artifact.size_in_bytes<=(kind==='release'?100*1024**2:512*1024)&&
    typeof artifact.digest==='string'&&/^sha256:[a-f0-9]{64}$(?![\s\S])/.test(artifact.digest)&&
    wf?.id===Number(context.runId)&&wf.repository_id===context.repositoryId&&wf.head_repository_id===context.repositoryId&&
    wf.head_branch==='main'&&wf.head_sha===context.commit,'original_native_artifact_metadata_invalid');
}
async function git(sourceRoot,args,maxBuffer=32*1024**2) {
  try { return (await exec('git',['-C',sourceRoot,...args],{encoding:'buffer',timeout:15000,maxBuffer,env:childEnv})).stdout; }
  catch { gateError('original_source_checkout_unverified'); }
}
async function exactSourceFile(sourceRoot,path) {
  check(await realpath(join(sourceRoot,path))===join(sourceRoot,path),'original_source_file_invalid');
  const actual=await lstat(join(sourceRoot,path));
  check(actual.isFile()&&!actual.isSymbolicLink()&&actual.size<=20*1024**2,'original_source_file_invalid');
  const expected=await git(sourceRoot,['cat-file','blob','HEAD:'+path]);
  check((await readFile(join(sourceRoot,path))).equals(expected),'original_source_file_mismatch');
  return expected;
}
async function canonicalJSON(path,code) {
  try {
    const raw=await readFile(path), value=JSON.parse(raw);
    check(raw.equals(Buffer.from(JSON.stringify(value,null,2)+'\n')),code);
    return value;
  } catch { gateError(code); }
}
function verifyReceipt(receipt, release, environment) {
  check(exact(receipt,['schemaVersion','environment','commit','runId','runAttempt','artifactDigest','bytesDigest',
    'schemaVersionExpected','result','scansPaused','smokeCoverage'])&&receipt.schemaVersion===1&&receipt.environment===environment&&
    receipt.result==='passed'&&receipt.scansPaused===true&&['empty','selectors','grid'].includes(receipt.smokeCoverage)&&
    ['commit','runId','runAttempt','artifactDigest','bytesDigest','schemaVersionExpected'].every(key=>receipt[key]===release[key]),
  'original_release_receipt_mismatch');
}
export async function verifyOriginalArtifactCustody({archives,context,sourceRoot,privateRoot}) {
  check(exact(context,['commit','runId','runAttempt','repositoryId'])&&identity(context.commit)&&runId(context.runId)&&
    runId(context.runAttempt)&&positive(context.repositoryId),'original_source_identity_invalid');
  check(exact(archives,['release','staging','production']),'original_archive_set_invalid');
  const kinds=['release','staging','production'];
  for(const kind of kinds){
    const entry=archives[kind];
    check(exact(entry,['path','metadata'])&&typeof entry.path==='string'&&entry.path.length>0,'original_archive_set_invalid');
    validateMetadata(entry.metadata,kind,context);
  }
  check(new Set(kinds.map(k=>archives[k].metadata.id)).size===3&&new Set(kinds.map(k=>resolve(archives[k].path))).size===3,
    'original_archive_set_invalid');
  sourceRoot=resolve(sourceRoot);privateRoot=resolve(privateRoot);
  const parent=await lstat(privateRoot);
  check(parent.isDirectory()&&!parent.isSymbolicLink()&&(parent.mode&0o077)===0&&await realpath(privateRoot)===privateRoot&&
    privateRoot!==repository.slice(0,-1)&&!privateRoot.startsWith(repository)&&privateRoot!==sourceRoot&&!privateRoot.startsWith(sourceRoot+'/'),'original_private_root_required');
  check((await git(sourceRoot,['rev-parse','HEAD'])).toString().trim()===context.commit,'original_source_checkout_unverified');
  // Verify tracked source bytes directly rather than invoking configured
  // diff/textconv/filter programs. No source build or checkout occurs.
  check(await realpath(sourceRoot)===sourceRoot,'original_source_checkout_unverified');
  const tracked=(await git(sourceRoot,['ls-tree','-r','-z','HEAD'])).toString().split('\0').filter(Boolean);
  check(tracked.length>0&&tracked.length<=5000,'original_source_checkout_unverified');
  let totalSourceBytes=0;
  for(const entry of tracked){
    const match=/^(100644|100755) blob ([a-f0-9]{40})\t([A-Za-z0-9_.@+/-]+)$/.exec(entry);
    check(match&&match[3].split('/').every(part=>part&&part!=='.'&&part!=='..'),'original_source_checkout_unverified');
    const path=join(sourceRoot,match[3]);const stat=await lstat(path);
    check(stat.isFile()&&!stat.isSymbolicLink()&&stat.size<=20*1024**2&&await realpath(path)===path,
      'original_source_checkout_unverified');
    totalSourceBytes+=stat.size;check(totalSourceBytes<=100*1024**2,'original_source_checkout_unverified');
    check(blobSha(await readFile(path))===match[2],'original_source_checkout_unverified');
  }
  for(const path of ['package-lock.json','infra/environments/staging.json','infra/environments/production.json'])
    await exactSourceFile(sourceRoot,path);
  await loadManifests(join(sourceRoot,'infra/environments'),'staging');
  const migrationPaths=tracked.map(entry=>entry.split('\t')[1]).filter(path=>path.startsWith('migrations/')).sort();
  check(migrationPaths.length>0&&migrationPaths.length<=100,'original_source_migrations_invalid');
  const directory=await mkdtemp(join(privateRoot,'original-release-'));
  try {
    for(const kind of kinds) {
      const entry=archives[kind], m=entry.metadata;
      try { await exec('python3',[here,resolve(entry.path),directory,kind,String(m.size_in_bytes),m.digest.slice(7)],
        {timeout:120000,maxBuffer:4096,env:childEnv}); }
      catch { gateError('original_archive_invalid'); }
    }
    const artifactDir=join(directory,'release');
    await canonicalJSON(join(artifactDir,'release.json'),'original_release_manifest_noncanonical');
    const release=await verifyArtifact({artifactDir,context,lockfile:join(sourceRoot,'package-lock.json')});
    check(migrationPaths.length===release.migrations.length&&
      migrationPaths.every((path,index)=>path==='migrations/'+release.migrations[index].path),'original_source_migrations_invalid');
    for(let i=0;i<migrationPaths.length;i++){
      const bytes=await exactSourceFile(sourceRoot,migrationPaths[i]);
      check(sha(bytes)===release.migrations[i].sha256&&bytes.length===release.migrations[i].size,'original_source_migration_mismatch');
    }
    for(const environment of ['staging','production']){
      const receipt=await canonicalJSON(join(directory,environment,'receipt.json'),'original_release_receipt_mismatch');
      verifyReceipt(receipt,release,environment);
    }
    return {directory,artifactDir,release,archiveReceipts:Object.fromEntries(kinds.map(kind=>[kind,{
      id:archives[kind].metadata.id,size:archives[kind].metadata.size_in_bytes,digest:archives[kind].metadata.digest,
    }]))};
  } catch(error) { await rm(directory,{recursive:true,force:true}); throw error; }
}
