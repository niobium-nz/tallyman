// Fixed private Contents create-only wrapper; no CLI or live caller here.
import { createHash } from 'node:crypto';
import { createEvidenceStore, evidencePath, MAX_EVIDENCE_BYTES } from './evidence-store.mjs';
import { gateError } from './private-files.mjs';

const API = 'https://api.github.com/repos/niobium-nz/tallyman.evidence';
const SHA = /^[a-f0-9]{40}$(?![\s\S])/;
const part = /^[A-Za-z0-9_.@+-]{1,128}$(?![\s\S])/;
const positive = v => Number.isSafeInteger(v) && v > 0;
const validSha = v => typeof v === 'string' && SHA.test(v);
const hash = b => createHash('sha256').update(b).digest('hex');
const blobHash = b => createHash('sha1').update('blob ' + b.length + '\0').update(b).digest('hex');
const fail = (ok, code = 'contents_workflow_free_unverified') => { if (!ok) gateError(code); };

export function createWorkflowFreeEvidenceStore({ token, fetcher = fetch, expectedIdentity, store }) {
  fail(typeof token === 'string' && token.length > 0 && typeof fetcher === 'function' &&
    expectedIdentity && Object.keys(expectedIdentity).length === 2 &&
    positive(expectedIdentity.repositoryId) && positive(expectedIdentity.ownerId), 'contents_identity_invalid');
  const pinned = Object.freeze({ repositoryId: expectedIdentity.repositoryId, ownerId: expectedIdentity.ownerId });
  // Trusted in-process adapter injection only; normal caller uses the
  // existing pinned Contents implementation without changing its source.
  store ??= createEvidenceStore({ token, fetcher, expectedIdentity: pinned });
  fail(typeof store.requireAbsent === 'function' && typeof store.get === 'function' && typeof store.put === 'function');
  let busy = false; const attempts = new Set();
  async function exclusive(operation) {
    fail(!busy, 'contents_operation_in_progress');
    busy = true;
    try { return await operation(); } finally { busy = false; }
  }
  async function read(suffix) {
    const url = API + suffix;
    try {
      const response = await fetcher(url, { method: 'GET', redirect: 'error', credentials: 'omit',
        referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(15000),
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28' } });
      fail(response?.status === 200 && response.redirected === false && (!response.url || response.url === url));
      let size = 0; const chunks = [];
      for await (const chunk of response.body) {
        size += chunk.length; fail(size <= 1024 * 1024); chunks.push(Buffer.from(chunk));
      }
      return JSON.parse(Buffer.concat(chunks));
    } catch { gateError('contents_workflow_free_unverified'); }
  }
  async function repository() {
    const r = await read('');
    fail(r?.id === pinned.repositoryId && r.owner?.id === pinned.ownerId && r.owner.login === 'niobium-nz' &&
      r.owner.type === 'User' && r.name === 'tallyman.evidence' && r.full_name === 'niobium-nz/tallyman.evidence' &&
      r.private === true && r.visibility === 'private' && r.default_branch === 'main' &&
      r.fork === false && r.archived === false && r.disabled === false, 'contents_repository_changed');
  }
  async function get(suffix) { await repository(); return read(suffix); }
  async function main() {
    const b = await get('/branches/main');
    fail(b?.name === 'main' && validSha(b.commit?.sha) && validSha(b.commit?.commit?.tree?.sha));
    return { commit: b.commit.sha, tree: b.commit.commit.tree.sha };
  }
  async function tree(sha) {
    fail(validSha(sha));
    const t = await get('/git/trees/' + sha + '?recursive=1');
    fail(t?.sha === sha && t.truncated === false && Array.isArray(t.tree) && t.tree.length <= 10000);
    const entries = new Map(), folded = new Set();
    for (const entry of t.tree) {
      fail(typeof entry?.path === 'string' && entry.path.length > 0 && entry.path.length <= 1024 &&
        entry.path.split('/').every(p => part.test(p) && p !== '.' && p !== '..') &&
        !/^\.github\/workflows(?:\/|$)/i.test(entry.path) && validSha(entry.sha));
      // No symlinks, submodules, special/unknown modes or case ambiguities.
      fail((entry.type === 'tree' && entry.mode === '040000') ||
        (entry.type === 'blob' && ['100644', '100755'].includes(entry.mode)));
      const lower = entry.path.toLowerCase();
      fail(!folded.has(lower)); folded.add(lower);
      entries.set(entry.path, { mode: entry.mode, type: entry.type, sha: entry.sha });
    }
    for (const path of entries.keys()) {
      const prefix = path.split('/').slice(0,-1).join('/');
      fail(!prefix || entries.get(prefix)?.type === 'tree');
    }
    return entries;
  }
  const sameMain = (a,b) => a.commit === b.commit && a.tree === b.tree;
  function absentPath(before, path) {
    const parts=path.split('/');
    for(let i=1;i<=parts.length;i++) {
      const prefix=parts.slice(0,i).join('/');
      for(const [name,entry] of before) if(name.toLowerCase()===prefix.toLowerCase())
        fail(i<parts.length && name===prefix && entry.type==='tree','contents_path_conflict');
    }
  }
  function exactAddedFile(before, after, path, expectedBlob) {
    fail(!before.has(path));
    const expected = after.get(path);
    fail(expected?.type === 'blob' && expected.mode === '100644' && expected.sha === expectedBlob);
    const components = path.split('/');
    const ancestors = new Set(components.slice(0,-1).map((_,i)=>components.slice(0,i+1).join('/')));
    for (const [name, previous] of before) {
      const current = after.get(name);
      fail(current && previous.mode === current.mode && previous.type === current.type);
      if (!ancestors.has(name)) fail(previous.sha === current.sha);
      else fail(previous.type === 'tree' && previous.sha !== current.sha);
    }
    for (const [name, current] of after)
      if (!before.has(name) && name !== path) fail(ancestors.has(name) && current.type === 'tree');
  }
  return {
    requireAbsent(scope,name) { return exclusive(()=>store.requireAbsent(scope,name)); },
    get(scope,name,receipt) { return exclusive(()=>store.get(scope,name,receipt)); },
    put(scope,name,input) { return exclusive(async()=>{
      const path=evidencePath(scope,name);
      fail(Buffer.isBuffer(input) && input.length>0 && input.length<=MAX_EVIDENCE_BYTES,'contents_size_invalid');
      fail(!attempts.has(path),'contents_write_attempted');
      const bytes=Buffer.from(input), expectedBlob=blobHash(bytes), expectedDigest=hash(bytes);
      const before=await main(), beforeTree=await tree(before.tree);
      absentPath(beforeTree,path);
      fail(sameMain(before,await main()),'contents_main_changed');
      // A postwrite mismatch is irreducibly ambiguous: the immutable attempt
      // is consumed even when the underlying create response is lost.
      attempts.add(path);
      const receipt=await store.put(scope,name,bytes);
      fail(receipt?.repositoryId===pinned.repositoryId && receipt.ownerId===pinned.ownerId &&
        receipt.path===path && receipt.branch==='main' && validSha(receipt.commit) &&
        receipt.blobSha===expectedBlob && receipt.sha256===expectedDigest && receipt.size===bytes.length,
        'contents_write_unverified');
      const created=await get('/git/commits/'+receipt.commit);
      fail(created?.sha===receipt.commit && validSha(created.tree?.sha) &&
        Array.isArray(created.parents) && created.parents.length===1 && created.parents[0]?.sha===before.commit,
        'contents_write_unverified');
      const after={commit:receipt.commit,tree:created.tree.sha};
      fail(after.commit!==before.commit && after.tree!==before.tree,'contents_write_unverified');
      exactAddedFile(beforeTree,await tree(after.tree),path,expectedBlob);
      fail(sameMain(after,await main()),'contents_main_changed');
      const retained=await store.get(scope,name,receipt);
      fail(Buffer.isBuffer(retained)&&retained.equals(bytes),'contents_write_unverified');
      fail(sameMain(after,await main()),'contents_main_changed');
      return receipt;
    }); }
  };
}
