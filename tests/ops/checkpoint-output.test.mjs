import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, stat, rename, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareRecoveryCheckpoint } from '../../scripts/ops/cli.mjs';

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
