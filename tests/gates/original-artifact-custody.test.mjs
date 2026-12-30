import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,cp,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {fixture,manifest} from '../release/helpers.mjs';
import {sealArtifact} from '../../scripts/release/artifact.mjs';
import {verifyOriginalArtifactCustody} from '../../scripts/gates/original-artifact-custody.mjs';

const exec=promisify(execFile);
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const zipScript=`
import io, os, sys, zipfile
root, out, variant = sys.argv[1:]
class NonSeekable(io.BytesIO):
    def seek(self,*args): raise OSError('fictional stream')
sink=NonSeekable() if variant in ('descriptor','descriptor_corrupt') else out
with zipfile.ZipFile(sink,'w',compression=zipfile.ZIP_DEFLATED) as z:
    for base, dirs, files in os.walk(root):
        dirs.sort()
        for f in sorted(files):
            p=os.path.join(base,f)
            z.write(p,os.path.relpath(p,root))
    if variant in ('directory','dir_crc','dir_local_flag','dir_local_method'):
        z.writestr('build/workers/default/assets/',b'')
    if variant=='traversal': z.writestr('../escape','fictional')
    if variant=='absolute': z.writestr('/tmp/escape-fiction','fictional')
    if variant=='backslash': z.writestr('build\\\\other','fictional')
    if variant=='duplicate': z.writestr('release.json','fictional')
    if variant=='case_collision': z.writestr('build/CONFIG.json','fictional')
    if variant=='prefix_collision': z.writestr('build/config.json/child','fictional')
    if variant=='unsafe_root': z.writestr('unexpected.json','fictional')
    if variant=='symlink':
        i=zipfile.ZipInfo('build/workers/default/assets/link');i.create_system=3;i.external_attr=0o120777<<16;z.writestr(i,'fiction-target')
    if variant=='oversize': z.writestr('build/workers/default/assets/too-large',b'x'*(20*1024*1024+1))
    if variant=='depth': z.writestr('build/workers/default/assets/'+ '/'.join(['x']*20),'fictional')
    if variant=='entry_count':
        for n in range(4000): z.writestr('build/workers/default/assets/f'+str(n),'')
    if variant=='unsupported':
        i=zipfile.ZipInfo('build/workers/default/assets/special');i.compress_type=zipfile.ZIP_BZIP2;z.writestr(i,'fictional')
if not isinstance(sink,str):
    with open(out,'wb') as f: f.write(sink.getvalue())
if variant in ('descriptor_corrupt','crc_corrupt','encrypted','central_disk','dir_crc','dir_local_flag','dir_local_method','local_flag','local_method','local_size'):
    import struct
    with zipfile.ZipFile(out) as z:
        entries=z.infolist(); index=len(entries)-1 if variant.startswith('dir_') else 0
        offset=entries[index].header_offset; compressed=entries[index].compress_size
        central=z.start_dir
    with open(out,'rb') as f:
        f.seek(central)
        for _ in range(index):
            header=f.read(46); lengths=struct.unpack_from('<HHH',header,28);f.seek(sum(lengths),1)
            central=f.tell()
    with open(out,'r+b') as f:
        f.seek(offset); header=f.read(30)
        name_length, extra_length=struct.unpack_from('<HH',header,26)
        if variant=='descriptor_corrupt':
            f.seek(offset+30+name_length+extra_length+compressed+4);f.write(struct.pack('<I',0))
        elif variant=='crc_corrupt':
            f.seek(offset+30+name_length+extra_length); byte=f.read(1);f.seek(-1,1);f.write(bytes([byte[0]^0xff]))
        elif variant=='central_disk':
            f.seek(central+34);f.write(struct.pack('<H',1))
        elif variant=='dir_crc':
            f.seek(central+16);f.write(struct.pack('<I',1))
            f.seek(offset+14);f.write(struct.pack('<I',1))
        elif variant in ('local_method','dir_local_method'):
            f.seek(offset+8);f.write(struct.pack('<H',0))
        elif variant in ('local_flag','dir_local_flag'):
            f.seek(offset+6);flags=struct.unpack('<H',f.read(2))[0];f.seek(offset+6);f.write(struct.pack('<H',flags^0x800))
        elif variant=='local_size':
            f.seek(offset+22);f.write(struct.pack('<I',1))
        else:
            f.seek(offset+6);flags=struct.unpack('<H',f.read(2))[0];f.seek(offset+6);f.write(struct.pack('<H',flags|1))
            f.seek(0);data=f.read();central=data.index(b'PK\\x01\\x02')
            f.seek(central+8);flags=struct.unpack('<H',f.read(2))[0];f.seek(central+8);f.write(struct.pack('<H',flags|1))
`;

async function setup(t) {
  const f=await fixture(t), root=await mkdtemp(join(tmpdir(),'tallyman-original-custody-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const sourceRoot=join(root,'source'), privateRoot=join(root,'private');
  await mkdir(sourceRoot,{mode:0o700});await mkdir(privateRoot,{mode:0o700});
  await mkdir(join(sourceRoot,'infra/environments'),{recursive:true});
  await cp(f.migrationsDir,join(sourceRoot,'migrations'),{recursive:true});
  await cp(f.lockfile,join(sourceRoot,'package-lock.json'));
  for(const env of ['staging','production'])await writeFile(join(sourceRoot,'infra/environments',env+'.json'),JSON.stringify(manifest(env)));
  await exec('git',['init','-q',sourceRoot]);
  await exec('git',['-C',sourceRoot,'add','.']);
  await exec('git',['-C',sourceRoot,'-c','user.name=Fictional','-c','user.email=fictional@example.invalid','commit','-qm','fixture']);
  const commit=(await exec('git',['-C',sourceRoot,'rev-parse','HEAD'])).stdout.trim();
  const context={commit,runId:'101',runAttempt:'1',repositoryId:17};
  const artifact=join(root,'original-sealed-fixture');
  const release=await sealArtifact({sourceDir:f.sourceDir,artifactDir:artifact,migrationsDir:join(sourceRoot,'migrations'),
    lockfile:join(sourceRoot,'package-lock.json'),context:{commit,runId:context.runId,runAttempt:context.runAttempt}});
  const origins={release:artifact};
  for(const env of ['staging','production']){
    origins[env]=join(root,env+'-origin');await mkdir(origins[env]);
    await writeFile(join(origins[env],'receipt.json'),JSON.stringify({schemaVersion:1,environment:env,commit,runId:context.runId,
      runAttempt:context.runAttempt,artifactDigest:release.artifactDigest,bytesDigest:release.bytesDigest,schemaVersionExpected:release.schemaVersionExpected,
      result:'passed',scansPaused:true,smokeCoverage:'empty'},null,2)+'\n');
  }
  const archives={};
  const make=async(kind,variant='valid')=>{
    const path=join(root,kind+'-'+variant+'.zip');await exec('python3',['-c',zipScript,origins[kind],path,variant]);
    const bytes=await readFile(path);
    archives[kind]={path,metadata:{id:1+['release','staging','production'].indexOf(kind),
      name:`tallyman-${kind}-${commit}-1`,expired:false,size_in_bytes:bytes.length,digest:'sha256:'+sha(bytes),
      workflow_run:{id:Number(context.runId),repository_id:17,head_repository_id:17,head_branch:'main',head_sha:commit}}};
  };
  for(const kind of Object.keys(origins))await make(kind);
  return {archives,context,sourceRoot,privateRoot,origins,release,make,verify:()=>verifyOriginalArtifactCustody({archives,context,sourceRoot,privateRoot})};
}
test('exact original ZIP and matching original source, both passed receipts, no mutation of raw archive',async t=>{
  const s=await setup(t);const input=await Promise.all(Object.values(s.archives).map(x=>readFile(x.path)));
  const verified=await s.verify();
  assert.equal(verified.release.artifactDigest,s.release.artifactDigest);
  assert.equal(verified.release.bytesDigest,s.release.bytesDigest);
  for(let n=0;n<input.length;n++)assert.ok(input[n].equals(await readFile(Object.values(s.archives)[n].path)));
  assert.deepEqual((await readdir(verified.artifactDir)).sort(),['build','migrations','release.json']);
});
test('native artifact metadata must exactly match digest, size, run/head, repo and kind',async t=>{
  const s=await setup(t), original=structuredClone(s.archives.release.metadata);
  for(const change of [{digest:'sha256:'+'0'.repeat(64)},{size_in_bytes:original.size_in_bytes+1},{expired:true},
    {workflow_run:{...original.workflow_run,id:102}},{workflow_run:{...original.workflow_run,head_sha:'a'.repeat(40)}},
    {name:'wrong-release'},{id:s.archives.staging.metadata.id}]){
    s.archives.release.metadata={...original,...change};await assert.rejects(s.verify());
    assert.deepEqual(await readdir(s.privateRoot),[]);
  }
});
for(const variant of ['traversal','absolute','backslash','duplicate','case_collision','prefix_collision','unsafe_root','symlink','oversize','depth','unsupported','entry_count','crc_corrupt','encrypted','central_disk','dir_crc','dir_local_flag','dir_local_method','local_flag','local_method','local_size','descriptor_corrupt'])
  test('archive refuses '+variant+' despite matching native size/digest',async t=>{
    const s=await setup(t);await s.make('release',variant);await assert.rejects(s.verify(),{code:'original_archive_invalid'});
    assert.deepEqual(await readdir(s.privateRoot),[]);
  });
test('production receipt mismatch fails even with matching ZIP metadata',async t=>{
  const s=await setup(t), path=join(s.origins.production,'receipt.json');
  const r=JSON.parse(await readFile(path,'utf8'));r.scansPaused=false;await writeFile(path,JSON.stringify(r,null,2)+'\n');
  await s.make('production','changed');await assert.rejects(s.verify(),{code:'original_release_receipt_mismatch'});
});
test('original source changes fail before extracting artifact',async t=>{
  const s=await setup(t);await writeFile(join(s.sourceRoot,'package-lock.json'),'changed');
  await assert.rejects(s.verify(),{code:'original_source_checkout_unverified'});
  assert.deepEqual(await readdir(s.privateRoot),[]);
});

test('valid explicit empty deflated directory is verified and not materialized as extra data',async t=>{
  const s=await setup(t);await s.make('release','directory');assert.equal((await s.verify()).release.artifactDigest,s.release.artifactDigest);
});
for(const [kind,filename,code] of [['release','release.json','original_release_manifest_noncanonical'],
  ['staging','receipt.json','original_release_receipt_mismatch'],['production','receipt.json','original_release_receipt_mismatch']]){
  test(kind+' rejects noncanonical raw JSON and duplicate keys despite matching ZIP digest',async t=>{
    const s=await setup(t), path=join(s.origins[kind],filename), original=await readFile(path,'utf8');
    for(const raw of [JSON.stringify(JSON.parse(original)),original.replace('"schemaVersion": 1','"schemaVersion": 1, "schemaVersion": 1')]){
      await writeFile(path,raw);await s.make(kind,'changed');await assert.rejects(s.verify(),{code});assert.deepEqual(await readdir(s.privateRoot),[]);
    }
  });
}

test('valid ordinary streaming data descriptors are accepted only with matching CRC and sizes',async t=>{
  const s=await setup(t);await s.make('release','descriptor');assert.equal((await s.verify()).release.artifactDigest,s.release.artifactDigest);
});
