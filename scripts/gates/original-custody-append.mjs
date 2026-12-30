// Fixed private append sequence; receives only locally verified custody input.
import {open} from 'node:fs/promises';
import {constants} from 'node:fs';
import {createHash} from 'node:crypto';
import {gateError} from './private-files.mjs';
const check=(v,code='custody_unverified')=>{if(!v)gateError(code);};
const digest=b=>createHash('sha256').update(b).digest('hex');
const json=v=>Buffer.from(JSON.stringify(v)+'\n');
const names={intent:'original-custody/intent.json',result:'original-custody/result.json',staging:'original-custody/staging-receipt.bin',production:'original-custody/production-receipt.bin'};
async function exactRaw(entry){
  const file=await open(entry.path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
    const s=await file.stat();check(s.isFile()&&s.size>0&&s.size<=100*1024**2&&s.size===entry.metadata.size_in_bytes&&(s.mode&0o077)===0);
    const bytes=Buffer.alloc(s.size);let offset=0;
    while(offset<bytes.length){const r=await file.read(bytes,offset,Math.min(64*1024,bytes.length-offset),offset);check(r.bytesRead>0);offset+=r.bytesRead;}
    check((await file.read(Buffer.alloc(1),0,1,offset)).bytesRead===0&&'sha256:'+digest(bytes)===entry.metadata.digest);
    return bytes;
  }finally{await file.close();}
}
export async function appendOriginalCustody({baseline,controller,retained,archives,sealed,store,assets,fence,preflight,onBeforeIntent=()=>{}}){
    check(typeof baseline.targetDigest==='string'&&/^[a-f0-9]{64}$(?![\s\S])/.test(baseline.targetDigest));
    check(controller&&Object.keys(controller).sort().join(',')==='commit,repositoryId,runAttempt,runId'&&
      controller.commit===baseline.source.commit&&controller.runAttempt==='1'&&typeof controller.runId==='string'&&
      /^[1-9][0-9]{0,19}$(?![\s\S])/.test(controller.runId)&&controller.runId!==baseline.source.runId&&
      Number.isSafeInteger(controller.repositoryId)&&controller.repositoryId>0&&controller.repositoryId===baseline.repositoryId);
    const scope='cohort-'+baseline.targetDigest.slice(0,32);
    const intent=json({schemaVersion:1,state:'intent',controller,target:baseline.target,targetDigest:baseline.targetDigest,source:baseline.source,
      recordDigest:baseline.recordDigest,bytesDigest:sealed.release.bytesDigest,archives:Object.fromEntries(['release','staging','production'].map(k=>[k,archives[k].metadata])),proofs:retained});
    await fence();
    for(const kind of ['release','staging','production'])await exactRaw(archives[kind]);
    for(const name of Object.values(names))await store.requireAbsent(scope,name);
    check(await preflight(scope));
    await fence();
    onBeforeIntent();
    const intentReceipt=await store.put(scope,names.intent,intent);
    check((await store.get(scope,names.intent,intentReceipt)).equals(intent));
    await fence();
    for(const name of [names.result,names.staging,names.production])await store.requireAbsent(scope,name);
    check((await store.get(scope,names.intent,intentReceipt)).equals(intent));
    await exactRaw(archives.release);
    const release=await assets.createRelease(scope);
    await fence();
    const archiveReceipt=await assets.put(scope,'archive',null,release,await exactRaw(archives.release));
    const receiptFiles={};
    for(const kind of ['staging','production']){
      await fence();
      const bytes=await exactRaw(archives[kind]);
      const receipt=await store.put(scope,names[kind],bytes);
      check((await store.get(scope,names[kind],receipt)).equals(bytes));
      receiptFiles[kind]=receipt;
    }
    check((await assets.get(scope,'archive',null,archiveReceipt)).equals(await exactRaw(archives.release)));
    await fence();
    for(const kind of ['staging','production'])check((await store.get(scope,names[kind],receiptFiles[kind])).equals(await exactRaw(archives[kind])));
    check((await store.get(scope,names.intent,intentReceipt)).equals(intent));
    await store.requireAbsent(scope,names.result);
    const result=json({schemaVersion:1,state:'verified',controller,targetDigest:baseline.targetDigest,source:baseline.source,
      intentDigest:digest(intent),intentReceipt,archiveReceipt,receiptFiles,bytesDigest:sealed.release.bytesDigest});
    await fence();
    const resultReceipt=await store.put(scope,names.result,result);
    check((await store.get(scope,names.result,resultReceipt)).equals(result));
    await fence();
    return true;
}
