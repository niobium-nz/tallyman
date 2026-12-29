#!/usr/bin/env node
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { verifyArtifact } from '../release/artifact.mjs';
import { evaluate, sha256 } from './evaluate.mjs';
import { matchesSchema } from './contract.mjs';
import { verifyCapturedScenario } from './collect.mjs';
import { verifyScheduledWorkload } from './workload.mjs';
import { verifyQueueWorkload } from './queue-workload.mjs';
import { gateError, readPrivateJSON, writePrivateJSON } from './private-files.mjs';

export function argumentsFor(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    if (!['--evidence', '--artifact-dir', '--lockfile', '--commit', '--private-report'].includes(key) || Object.hasOwn(result, key) || !argv[index + 1] || argv[index + 1].startsWith('--')) gateError('invalid_arguments');
    result[key] = argv[index + 1];
  }
  if (!['--evidence', '--artifact-dir', '--lockfile', '--commit'].every(key => result[key]) || !/^[a-f0-9]{40}$/.test(result['--commit'])) gateError('invalid_arguments');
  return result;
}
/** Read-only private verification for operator workflows. No logging or report writes.
 * Throws for invalid input/artifact/proof bytes. A returned report may still be failed:
 * callers must require report.public.status === 'passed' before authorizing work.
 * evidenceSha256 covers the exact original evidence file bytes, not a serialization.
 */
export async function verifyGateEvidence({ evidenceFile, artifactDir, lockfile, commit } = {}) {
  if (![evidenceFile, artifactDir, lockfile].every(value => typeof value === 'string' && value.length > 0) ||
    typeof commit !== 'string' || !/^[a-f0-9]{40}$/.test(commit)) gateError('invalid_arguments');
  const input = await readPrivateJSON(evidenceFile);
  const releasePath = resolve(artifactDir, 'release.json');
  const identity = JSON.parse(await readFile(releasePath, 'utf8'));
  // Verify every sealed build/migration byte, not merely a user-supplied digest string.
  const release = await verifyArtifact({ artifactDir, lockfile,
    context: { commit, runId: identity.runId, runAttempt: identity.runAttempt } });
  const verifiedProofs = new Set(), verifiedTelemetry = new Set(), verifiedWorkloads = new Set(), verifiedQueueWorkloads = new Map();
  const proofValues = new Map(), proofBytes = new Map();
  if (matchesSchema(input.value)) {
    for (const proof of input.value.proofs) {
      const file = await readPrivateJSON(resolve(dirname(input.path), proof.file));
      if (sha256(file.bytes) !== proof.sha256) gateError('proof_digest_mismatch');
      verifiedProofs.add(proof.sha256);
      proofValues.set(proof.sha256, file.value);
      proofBytes.set(proof.sha256, file.bytes);
    }
    for (const scenario of input.value.scenarios) {
      verifyCapturedScenario(proofValues.get(scenario.rawProofSha256), scenario);
      verifiedTelemetry.add(scenario.rawProofSha256);
      if (scenario.handler === 'scheduled') {
        verifyScheduledWorkload(proofValues.get(scenario.rawProofSha256), proofValues.get(scenario.workloadProofSha256),
          scenario, { rawProofSha256: scenario.rawProofSha256 });
        verifiedWorkloads.add(scenario.workloadProofSha256);
      }
      if (scenario.id === 'queue_over_limit') {
        const receipt = proofValues.get(scenario.workloadProofSha256), factsHash = receipt?.factsProofSha256;
        if (!['commit', 'artifactDigest', 'bytesDigest'].every(key => receipt?.[key] === release[key])) gateError('queue_loss_artifact_mismatch');
        await verifyQueueWorkload(proofValues.get(scenario.rawProofSha256), proofValues.get(factsHash), receipt, scenario,
          { rawBytes: proofBytes.get(scenario.rawProofSha256), factsBytes: proofBytes.get(factsHash) });
        verifiedQueueWorkloads.set(scenario.workloadProofSha256, factsHash);
      }
    }
  }
  const report = evaluate(input.value, release, { verifiedProofs, verifiedTelemetry, verifiedWorkloads, verifiedQueueWorkloads });
  return { release, report, evidenceSha256: sha256(input.bytes) };
}
export async function main(argv = process.argv.slice(2)) {
  const args = argumentsFor(argv);
  const { report } = await verifyGateEvidence({ evidenceFile: args['--evidence'], artifactDir: args['--artifact-dir'],
    lockfile: args['--lockfile'], commit: args['--commit'] });
  if (args['--private-report']) await writePrivateJSON(args['--private-report'], report);
  console.log(JSON.stringify(report.public));
  return report.public.status === 'passed' ? 0 : 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(code => { process.exitCode = code; }).catch(() => {
    // No exception text, paths, identity, artifact digest or raw response reaches public output.
    console.log(JSON.stringify({ gate: 'deployed_cloudflare_free', status: 'failed', checks: { inputs: 'failed' }, advisories: [] }));
    process.exitCode = 1;
  });
}
