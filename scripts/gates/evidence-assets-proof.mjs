// Fixed large fictional storage proof; never a deployed gate or backup.
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { createLargeEvidenceStore } from './evidence-assets.mjs';
import { verifyPinnedSmallProof } from './small-evidence-pin.mjs';
import { evidenceAssetsProofContext, verifyProtection } from '../release/protection.mjs';
import { gateError } from './private-files.mjs';

// Explicitly larger than the small Contents adapter cap; no real evidence.
const SIZE = 1024 * 1024 + 17;
const BYTES = Buffer.alloc(SIZE);
for (let i = 0; i < SIZE; i++) BYTES[i] = i % 251;
export const FICTIONAL_SHA256 = 'f4bf9b8dec6e3e28b2ec33266145d244fe97a6bce1ec054ace053bab67d2ef9a';

export async function runLargeEvidenceProof({ env = process.env, fetcher = fetch, now = Date.now() } = {}) {
  const identity = evidenceAssetsProofContext(env);
  if (createHash('sha256').update(BYTES).digest('hex') !== FICTIONAL_SHA256) gateError('asset_proof_bytes_invalid');
  await verifyProtection({ environment: 'staging', operation: 'evidence-assets-proof',
    context: env, token: env.GH_TOKEN, fetcher });
  const verified = await verifyPinnedSmallProof({ pin: env.TALLYMAN_GATE_EVIDENCE_PROOF_PIN,
    ghToken: env.GH_TOKEN, evidenceToken: env.TALLYMAN_GATE_EVIDENCE_TOKEN, fetcher, now, sourceCommit: identity.commit });
  const expectedIdentity = { repositoryId: verified.repositoryId, ownerId: verified.ownerId };
  const scope = `proof-${identity.runId}`, store = createLargeEvidenceStore({ token: env.TALLYMAN_GATE_EVIDENCE_TOKEN, fetcher, expectedIdentity });
  const directory = await mkdtemp(join(tmpdir(), 'tallyman-fictional-large-evidence-'));
  try {
    const source = join(directory, 'source.bin'), target = join(directory, 'restored.bin');
    await writeFile(source, BYTES, { mode: 0o600, flag: 'wx' });
    const release = await store.createRelease(scope);
    const receipt = await store.put(scope, 'proof', null, release, await readFile(source));
    if (receipt.sha256 !== FICTIONAL_SHA256 || receipt.size !== SIZE) gateError('asset_proof_mismatch');
    const restore = createLargeEvidenceStore({ token: env.TALLYMAN_GATE_EVIDENCE_TOKEN, fetcher, expectedIdentity });
    await writeFile(target, await restore.get(scope, 'proof', null, receipt), { mode: 0o600, flag: 'wx' });
    if (!(await readFile(target)).equals(BYTES)) gateError('asset_proof_mismatch');
    return true;
  } finally { await rm(directory, { recursive: true, force: true }); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 2) gateError('asset_proof_arguments_invalid');
    await runLargeEvidenceProof();
    console.log(JSON.stringify({ private_large_storage_proof: 'passed', validation_gate: 'not_evaluated' }));
  } catch {
    // No filenames, token, IDs, raw response, signed URL or stack in public logs.
    console.log(JSON.stringify({ private_large_storage_proof: 'failed', validation_gate: 'not_evaluated' }));
    process.exitCode = 1;
  }
}
