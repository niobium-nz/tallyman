import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, stat, rename, symlink, link, chmod, truncate, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main, prepareRecoveryCheckpoint, verifyRecoveryCheckpointCopy } from '../../scripts/ops/cli.mjs';

const checkout = fileURLToPath(new URL('../..', import.meta.url));
const synthetic = { version: 1, payload: { fictional: true }, digest: 'invented' };
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'tally-checkpoint-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
test('recovery preparation reserves a private exclusive destination before the fictional operation', async t => {
  const dir = await fixture(t), path = join(dir, 'new', 'nested', 'checkpoint.json');
  let calls = 0;
  const operator = { async prepareRecovery() {
    calls++;
    const file = await stat(path);
    assert.equal(file.size, 0); assert.equal(file.mode & 0o077, 0);
    return synthetic;
  } };
  assert.deepEqual(await prepareRecoveryCheckpoint(operator, path), synthetic);
  assert.equal(calls, 1);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), synthetic);
  await assert.rejects(prepareRecoveryCheckpoint(operator, path), { code: 'EEXIST' });
  assert.equal(calls, 1);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), synthetic);
});
test('invalid output, existing file and redirected checkout parent fail before any fictional recovery operation', async t => {
  const dir = await fixture(t), existing = join(dir, 'existing.json');
  await writeFile(existing, 'preserve', { mode: 0o600 });
  await symlink(checkout, join(dir, 'checkout-link'));
  let calls = 0; const operator = { async prepareRecovery() { calls++; return synthetic; } };
  await assert.rejects(prepareRecoveryCheckpoint(operator, existing), { code: 'EEXIST' });
  await assert.rejects(prepareRecoveryCheckpoint(operator, join(existing, 'checkpoint')), { code: 'ENOTDIR' });
  await assert.rejects(prepareRecoveryCheckpoint(operator, join(checkout, 'checkpoint.json')), { code: 'private_file_must_be_outside_checkout' });
  await assert.rejects(prepareRecoveryCheckpoint(operator, join(dir, 'checkout-link', 'never-create', 'checkpoint.json')), { code: 'private_file_must_be_outside_checkout' });
  assert.equal(await readFile(existing, 'utf8'), 'preserve');
  assert.equal(calls, 0);
});
test('an ambiguous fictional failure preserves the reserved empty file and never repeats preparation', async t => {
  const dir = await fixture(t), path = join(dir, 'failed.json');
  let calls = 0;
  const operator = { async prepareRecovery() { calls++; throw new Error('fictional interrupted recovery'); } };
  await assert.rejects(prepareRecoveryCheckpoint(operator, path), /fictional interrupted recovery/);
  const info = await stat(path); assert.equal(info.size, 0); assert.equal(info.mode & 0o077, 0);
  await assert.rejects(prepareRecoveryCheckpoint(operator, path), { code: 'EEXIST' });
  assert.equal(calls, 1);
});
test('changed reserved destination refuses to write checkpoint and preserves the replacement', async t => {
  const dir = await fixture(t), path = join(dir, 'checkpoint.json'), reserved = join(dir, 'reserved.json');
  let calls = 0;
  const operator = { async prepareRecovery() {
    calls++;
    await rename(path, reserved); await writeFile(path, 'unrelated', { mode: 0o600 });
    return synthetic;
  } };
  await assert.rejects(prepareRecoveryCheckpoint(operator, path), { code: 'private_checkpoint_changed' });
  assert.equal(calls, 1); assert.equal(await readFile(path, 'utf8'), 'unrelated');
  assert.equal((await stat(reserved)).size, 0);
});

function copyFixture() {
  const manifest = { schemaVersion: 1, environment: 'staging', hostname: 'staging.tallyman.niobium.co.nz',
    workerName: 'tallyman-staging', ownership: { marker: 'tallyman:v1:staging', workerCreated: true },
    database: { name: 'tallyman-staging', id: 'fictional-db-id' }, queue: { name: 'tallyman-staging-jobs', id: null },
    access: { applicationId: null, policyId: null, servicePolicyId: null, audience: null, issuer: null }, domain: { id: null } };
  const payload = { environment: manifest.environment, databaseId: manifest.database.id, workerName: manifest.workerName,
    recoveryId: 'fictional-incident', capturedAt: 1, totals: [], policies: [], evidence: [], slots: [], developmentCap: 1_000_000 };
  const value = { version: 1, payload, digest: createHash('sha256').update(JSON.stringify(payload)).digest('hex') };
  return { manifest, value, bytes: JSON.stringify(value, null, 2) + '\n' };
}
test('local copy check works without protected credentials and makes no admission claim', async t => {
  const dir = await fixture(t), a = join(dir, 'original'), b = join(dir, 'copy'), m = join(dir, 'manifest');
  const { manifest, bytes } = copyFixture();
  await writeFile(a, bytes, { mode: 0o600 }); await writeFile(b, bytes, { mode: 0o600 });
  await writeFile(m, JSON.stringify(manifest), { mode: 0o600 });
  const expected = { checkpointCopiesMatch: true, checkpointStructureValid: true,
    durabilityVerified: false, quiescenceVerified: false, recoveryAuthorized: false };
  assert.deepEqual(await verifyRecoveryCheckpointCopy(manifest, a, b), expected);
  const log = t.mock.method(console, 'log', () => {});
  await main(['checkpoint-verify','--environment','staging','--manifest',m,'--checkpoint',a,'--retained-copy',b], {});
  assert.deepEqual(JSON.parse(log.mock.calls[0].arguments[0]), { ok: true, operation: 'checkpoint-verify', ...expected });
  await assert.rejects(main(['checkpoint-verify','--environment','staging','--manifest',m,'--checkpoint',a,'--retained-copy',b,'--apply'],{}), { code: 'invalid_cli_arguments' });
  assert.equal(await readFile(a, 'utf8'), bytes); assert.equal(await readFile(b, 'utf8'), bytes);
});
test('copy check rejects mismatches, same file, nonprivate file and invalid checkpoint scope or digest', async t => {
  const dir = await fixture(t), a = join(dir, 'original'), b = join(dir, 'copy'), alias = join(dir, 'alias');
  const { manifest, value, bytes } = copyFixture();
  await writeFile(a, bytes, { mode: 0o600 }); await writeFile(b, bytes + ' ', { mode: 0o600 });
  await assert.rejects(verifyRecoveryCheckpointCopy(manifest, a, b), { code: 'checkpoint_copy_mismatch' });
  await link(a, alias);
  await assert.rejects(verifyRecoveryCheckpointCopy(manifest, a, alias), { code: 'distinct_checkpoint_copy_required' });
  await writeFile(b, bytes); await chmod(b, 0o644);
  await assert.rejects(verifyRecoveryCheckpointCopy(manifest, a, b), { code: 'private_file_permissions_or_size' });
  await chmod(b, 0o600);
  await assert.rejects(verifyRecoveryCheckpointCopy({ ...manifest, environment: 'production' }, a, b), { code: 'checkpoint_scope_mismatch' });
  const invalid = JSON.stringify({ ...value, digest: 'invalid' });
  await writeFile(a, invalid); await writeFile(b, invalid);
  await assert.rejects(verifyRecoveryCheckpointCopy(manifest, a, b), { code: 'invalid_checkpoint' });
});

test('copy check rejects unavailable, empty, oversized or checkout files without performing any operation', async t => {
  const dir = await fixture(t), a = join(dir, 'original'), b = join(dir, 'copy');
  const { manifest, bytes } = copyFixture();
  await writeFile(a, bytes, { mode: 0o600 }); await writeFile(b, '', { mode: 0o600 });
  await assert.rejects(verifyRecoveryCheckpointCopy(manifest, a, b), { code: 'private_file_permissions_or_size' });
  await truncate(b, 10_000_001);
  await assert.rejects(verifyRecoveryCheckpointCopy(manifest, a, b), { code: 'private_file_permissions_or_size' });
  await assert.rejects(verifyRecoveryCheckpointCopy(manifest, a, dir), { code: 'private_file_permissions_or_size' });
  await assert.rejects(verifyRecoveryCheckpointCopy(manifest, a, join(dir, 'missing')), { code: 'ENOENT' });
  await assert.rejects(verifyRecoveryCheckpointCopy(manifest, a, join(checkout, 'README.md')), { code: 'private_file_must_be_outside_checkout' });
  await assert.rejects(main(['checkpoint-verify','--environment','staging','--checkpoint',a], {}), { code: 'invalid_cli_arguments' });
  await assert.rejects(main(['recovery-restore','--environment','staging','--checkpoint',a,'--retained-copy',b,'--apply'], {}), { code: 'invalid_cli_arguments' });
  await assert.rejects(main(['recovery-restore','--environment','staging','--checkpoint',a,'--apply'], {}), { code: 'missing_protected_credentials' });
});
