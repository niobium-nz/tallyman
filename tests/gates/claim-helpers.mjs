import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { setupFixtureStart } from './fixture-helpers.mjs';

/** Real SQLite plus synthetic API only; reusable for claims preparation -> activation tests. */
export async function setupClaims(t) {
  const f = await setupFixtureStart(t, 'oversized');
  f.remote.queue.settings.delivery_paused = true;
  f.remote.claimBatches = 0;
  const underlying = f.options.api;
  const api = { ...underlying, async write(method, path, body) {
    if (!body?.batch || body.batch[0]?.params?.[0] !== `${f.prepared.approvalId}-claims`) {
      return underlying.write(method, path, body);
    }
    assert.equal(method, 'POST'); assert.ok(path.endsWith(`/${f.state.database.id}/query`));
    assert.equal(f.remote.settings.bindings.find(binding => binding.name === 'SCANS_ENABLED').text, 'false');
    assert.equal(f.remote.queue.settings.delivery_paused, true); assert.equal(f.remote.cron.length, 0);
    assert.equal(f.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
    assert.equal((await f.privateJSON('profile-result.json')).state, 'configured');
    const intent = await f.privateJSON('claim-intent.json');
    assert.equal(intent.state, 'claim_intent'); assert.equal(JSON.stringify(intent.claimReceipt), body.batch[0].params.at(-1));
    f.remote.claimBatches++; f.remote.events.push('claims'); await f.remote.beforeClaims?.();
    f.db.exec('BEGIN IMMEDIATE'); let results;
    try { results = body.batch.map(statement => ({ success: true, results: f.db.prepare(statement.sql).all(...statement.params) })); f.db.exec('COMMIT'); }
    catch (error) { f.db.exec('ROLLBACK'); throw error; }
    await f.remote.afterClaims?.();
    if (f.remote.ambiguous === 'claims') throw new Error('synthetic response lost after claims');
    if (f.remote.badBatch === 'empty') return [];
    if (f.remote.badBatch === 'returning') results.at(-1).results = [];
    return results;
  } };
  const options = { ...f.options, api };
  return { ...f, options, receiptFile: join(options.outputDir, 'result.json'),
    readReceipt: async () => JSON.parse(await readFile(join(options.outputDir, 'result.json'), 'utf8')) };
}
