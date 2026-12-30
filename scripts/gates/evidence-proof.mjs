// Fixed harmless storage proof. No gate mutation, Cloudflare or provider.
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { createEvidenceStore } from './evidence-store.mjs';
import { evidenceProofContext, verifyProtection } from '../release/protection.mjs';
import { gateError } from './private-files.mjs';

const NAME = 'fictional-storage-proof.json';
const BYTES = Buffer.from('{"schemaVersion":1,"fictional":true,"proof":"storage-only"}\n');

// Test injection is in-process only; executable has no arguments or arbitrary input.
export async function runEvidenceProof({ env = process.env, fetcher = fetch } = {}) {
  const identity = evidenceProofContext(env);
  await verifyProtection({ environment: 'staging', operation: 'evidence-proof', context: env,
    token: env.GH_TOKEN, fetcher });
  const scope = `proof-${identity.runId}`;
  const store = createEvidenceStore({ token: env.TALLYMAN_GATE_EVIDENCE_TOKEN, fetcher });
  const directory = await mkdtemp(join(tmpdir(), 'tallyman-fictional-evidence-'));
  try {
    const source = join(directory, 'source.json');
    const target = join(directory, 'restored.json');
    await writeFile(source, BYTES, { mode: 0o600, flag: 'wx' });
    const receipt = await store.put(scope, NAME, await readFile(source));
    // New adapter instance: restore from the independent durable receipt
    // rather than from an in-memory byte cache. No remote deletion.
    const restore = createEvidenceStore({ token: env.TALLYMAN_GATE_EVIDENCE_TOKEN, fetcher });
    const restored = await restore.get(scope, NAME, receipt);
    await writeFile(target, restored, { mode: 0o600, flag: 'wx' });
    if (!(await readFile(target)).equals(BYTES)) gateError('evidence_restore_mismatch');
    return true;
  } finally { await rm(directory, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 2) gateError('evidence_proof_arguments_invalid');
    await runEvidenceProof();
    console.log(JSON.stringify({ private_storage_proof: 'passed', validation_gate: 'not_evaluated' }));
  } catch {
    // Never print a path, raw response, receipt, token, ID or stack.
    console.log(JSON.stringify({ private_storage_proof: 'failed', validation_gate: 'not_evaluated' }));
    process.exitCode = 1;
  }
}
