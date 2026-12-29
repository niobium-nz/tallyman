import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { resolveFixtureRelease } from '../../scripts/gates/release-record.mjs';

const originalId = 'release-12345-1-staging', bytesDigest = 'c'.repeat(64);
function setup(t) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec("CREATE TABLE audit_events(id TEXT PRIMARY KEY,event_type TEXT NOT NULL,subject_id TEXT NOT NULL,details_json TEXT NOT NULL CHECK(json_valid(details_json)))");
  const release = { commit: 'a'.repeat(40), runId: '12345', runAttempt: '1', artifactDigest: 'b'.repeat(64), versionId: 'version-original' };
  const original = { schemaVersion: 1, environment: 'staging', state: 'passed', scansPaused: true,
    commit: release.commit, runId: release.runId, runAttempt: release.runAttempt, artifactDigest: release.artifactDigest,
    deployedVersion: release.versionId };
  const save = (id, record, event = 'release_record', subject = 'release') => db.prepare(`INSERT INTO audit_events VALUES(?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET event_type=excluded.event_type,subject_id=excluded.subject_id,details_json=excluded.details_json`)
    .run(id, event, subject, typeof record === 'string' ? record : JSON.stringify(record));
  save(originalId, original);
  const originalRaw = JSON.stringify(original);
  const restored = { ...original, bytesDigest, deployedVersion: 'version-restored',
    restoration: { id: 'oversized', originalReleaseId: originalId, originalReleaseRecord: originalRaw } };
  const restoredId = `${originalId}-restore-oversized`;
  const operator = { async query(sql, params) { assert.match(sql, /^SELECT /); return db.prepare(sql).all(...params); } };
  return { db, release, original, originalRaw, restored, restoredId, save,
    options: { operator, release, bytesDigest } };
}

test('legacy original resolves directly and does not adopt a restoration', async t => {
  const s = setup(t); s.save(s.restoredId, s.restored);
  const result = await resolveFixtureRelease(s.options);
  assert.deepEqual(result, { recordId: originalId, recordRaw: s.originalRaw, record: s.original,
    originalId, originalRaw: s.originalRaw, original: s.original });
});
test('original bytesDigest is verified when present', async t => {
  const s = setup(t); s.original.bytesDigest = bytesDigest; s.save(originalId, s.original);
  assert.equal((await resolveFixtureRelease(s.options)).record.bytesDigest, bytesDigest);
  s.original.bytesDigest = 'd'.repeat(64); s.save(originalId, s.original);
  await assert.rejects(resolveFixtureRelease(s.options), { code: 'fixture_release_bytes_mismatch' });
});
test('restored version resolves to its own journal while preserving original identity and raw record', async t => {
  const s = setup(t); s.save(s.restoredId, s.restored); s.release.versionId = s.restored.deployedVersion;
  const before = s.db.prepare('SELECT * FROM audit_events ORDER BY id').all();
  const result = await resolveFixtureRelease(s.options);
  assert.equal(result.recordId, s.restoredId); assert.deepEqual(result.record, s.restored);
  assert.equal(result.originalId, originalId); assert.equal(result.originalRaw, s.originalRaw);
  assert.equal(result.recordRaw, JSON.stringify(s.restored)); assert.deepEqual(result.original, s.original);
  assert.deepEqual(s.db.prepare('SELECT * FROM audit_events ORDER BY id').all(), before);
});

const invalidOriginals = [
  ['failed', s => { s.original.state = 'failed'; }],
  ['production', s => { s.original.environment = 'production'; }],
  ['unpaused', s => { s.original.scansPaused = false; }],
  ['wrong commit', s => { s.original.commit = 'd'.repeat(40); }],
  ['wrong build run', s => { s.original.runId = '999'; }],
  ['wrong build attempt', s => { s.original.runAttempt = '2'; }],
  ['wrong artifact', s => { s.original.artifactDigest = 'd'.repeat(64); }],
  ['invalid version', s => { s.original.deployedVersion = ''; }],
  ['recursive association', s => { s.original.restoration = s.restored.restoration; }],
  ['null restoration marker', s => { s.original.restoration = null; }],
];
for (const [label, mutate] of invalidOriginals) test(`${label} original cannot authorize either deployment`, async t => {
  const s = setup(t); mutate(s); s.save(originalId, s.original); s.save(s.restoredId, s.restored);
  await assert.rejects(resolveFixtureRelease(s.options));
  s.release.versionId = s.restored.deployedVersion; await assert.rejects(resolveFixtureRelease(s.options));
});

const invalidRestorations = [
  ['failed', s => { s.restored.state = 'failed'; }],
  ['production', s => { s.restored.environment = 'production'; }],
  ['unpaused', s => { s.restored.scansPaused = false; }],
  ['wrong run', s => { s.restored.runId = '999'; }],
  ['wrong attempt', s => { s.restored.runAttempt = '2'; }],
  ['wrong artifact', s => { s.restored.artifactDigest = 'd'.repeat(64); }],
  ['missing bytes digest', s => { delete s.restored.bytesDigest; }],
  ['wrong bytes digest', s => { s.restored.bytesDigest = 'd'.repeat(64); }],
  ['different original record', s => { s.restored.restoration.originalReleaseRecord = JSON.stringify(s.original, null, 2); }],
  ['different parent', s => { s.restored.restoration.originalReleaseId = 'release-999-1-staging'; }],
  ['extra restoration metadata', s => { s.restored.restoration.parent = 'other'; }],
  ['invalid slug', s => { s.restored.restoration.id = 'UPPER'; }],
  ['oversized slug', s => { s.restored.restoration.id = 'a'.repeat(33); }],
  ['mismatched row id', s => { s.restoredId += '-other'; }],
  ['wrong event', s => { s.event = 'other'; }],
  ['wrong subject', s => { s.subject = 'other'; }],
];
for (const [label, mutate] of invalidRestorations) test(`${label} restoration is rejected`, async t => {
  const s = setup(t); mutate(s); s.save(s.restoredId, s.restored, s.event, s.subject);
  s.release.versionId = 'version-restored'; await assert.rejects(resolveFixtureRelease(s.options));
});

test('missing or multiple candidate restoration journals cannot authorize a version', async t => {
  const s = setup(t); s.release.versionId = 'version-restored';
  await assert.rejects(resolveFixtureRelease(s.options), { code: 'fixture_restoration_record_missing_or_ambiguous' });
  s.save(s.restoredId, s.restored);
  s.save(`${originalId}-restore-other`, { ...s.restored, restoration: { ...s.restored.restoration, id: 'other' } });
  await assert.rejects(resolveFixtureRelease(s.options), { code: 'fixture_restoration_record_missing_or_ambiguous' });
});
test('the canonical original remains mandatory even with a passed restoration', async t => {
  const s = setup(t); s.save(s.restoredId, s.restored); s.release.versionId = s.restored.deployedVersion;
  s.db.prepare('DELETE FROM audit_events WHERE id=?').run(originalId);
  await assert.rejects(resolveFixtureRelease(s.options), { code: 'fixture_release_record_missing' });
});
