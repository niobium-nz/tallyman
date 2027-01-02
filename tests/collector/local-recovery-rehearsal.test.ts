import { createHash } from 'node:crypto';
import { mkdtempSync, copyFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { TallymanRepository } from '../../src/db/repository';
import { consumeBatch } from '../../src/worker/consumer';
import { dispatchPending } from '../../src/worker/dispatcher';
import type { Env, JobMessage } from '../../src/worker/env';
import { configFixture } from '../db/fixtures';
import { SqliteD1 } from '../db/sqlite-d1';
// @ts-expect-error The existing Node operator module is intentionally JavaScript.
import { RemoteOperations, validateCheckpoint } from '../../scripts/ops/control.mjs';

const NOW = Date.parse('2027-01-05T23:00:00Z') / 1000;
const account = '0'.repeat(32);
const manifest = { environment: 'staging', workerName: 'fictional-recovery-test',
  database: { id: '00000000-0000-4000-8000-000000000101' },
  queue: { id: '00000000-0000-4000-8000-000000000102', name: 'fictional-recovery-jobs' } };
const worker = `/accounts/${account}/workers/scripts/${manifest.workerName}`;
const queryPath = `/accounts/${account}/d1/database/${manifest.database.id}/query`;
const restorePath = `/accounts/${account}/d1/database/${manifest.database.id}/time_travel/restore`;
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
type Binding = { name: string; type: string; id?: string; text?: string };
type Statement = { sql: string; params?: (string | number | null)[] };

/** Fixture transport for the real recovery operator. Exactly one actual local
 * SQLite file rewind, not a Cloudflare Time Travel simulation presented as native proof. */
class LocalRecoveryTransport {
  db: SqliteD1;
  readonly live: string;
  readonly snapshot: string;
  restoreCalls = 0;
  private versionNumber = 1;
  private bindings: Binding[] = [
    { name: 'DB', type: 'd1', id: manifest.database.id },
    { name: 'ENVIRONMENT', type: 'plain_text', text: 'staging' },
    { name: 'SCANS_ENABLED', type: 'plain_text', text: 'true' },
  ];
  constructor(root: string) {
    this.live = join(root, 'disposable.sqlite'); this.snapshot = join(root, 'earlier.sqlite');
    this.db = new SqliteD1(this.live, false);
    // This disposable local test is a logical restore/replay exercise, not
    // power-loss durability or a VM storage benchmark. Batch initial schema
    // writes and avoid hundreds of host-volume fsyncs on shared worker.
    this.db.sqlite.exec('PRAGMA synchronous=OFF; BEGIN IMMEDIATE');
    try { this.db.migrate(); this.db.sqlite.exec('COMMIT'); }
    catch (error) { this.db.sqlite.exec('ROLLBACK'); this.db.sqlite.close(); throw error; }
  }
  text(name: string) { return this.bindings.find(x => x.name === name)?.text; }
  version() { return `00000000-0000-4000-8000-${String(this.versionNumber).padStart(12, '0')}`; }
  async get(path: string) {
    if (path === worker + '/settings') return { bindings: structuredClone(this.bindings) };
    if (path === worker + '/versions?per_page=1') return { items: [{ id: this.version() }] };
    if (path === worker + '/deployments?per_page=1') return { deployments: [{ versions: [{ version_id: this.version(), percentage: 100 }] }] };
    if (path === worker + '/versions/' + this.version()) return { id: this.version(), resources: { bindings: structuredClone(this.bindings) } };
    if (path === worker + '/schedules') return { schedules: [] }; // No timer/worker is launched by this fixture.
    if (path === `/accounts/${account}/queues/${manifest.queue.id}`) return {
      queue_id: manifest.queue.id, queue_name: manifest.queue.name, settings: { delivery_paused: true },
    };
    throw new Error('unexpected local read');
  }
  private execute({ sql, params = [] }: Statement) {
    return { success: true, results: this.db.sqlite.prepare(sql).all(...params) };
  }
  async write(method: string, path: string, body: FormData | Statement | { batch: Statement[] }) {
    if (path === worker + '/settings') {
      expect(method).toBe('PATCH'); expect(body).toBeInstanceOf(FormData);
      const settings = (body as FormData).get('settings'); expect(settings).toBeInstanceOf(Blob);
      const next = JSON.parse(await (settings as Blob).text()) as { bindings: Binding[] };
      this.bindings = next.bindings.map(x => {
        if (x.type !== 'inherit') {
          expect(x.type).toBe('plain_text'); expect(['SCANS_ENABLED', 'RECOVERY_LOCK']).toContain(x.name);
          return x;
        }
        const old = this.bindings.find(y => y.name === x.name); expect(old).toBeDefined(); return structuredClone(old!);
      });
      this.versionNumber++; return {};
    }
    expect(method).toBe('POST'); expect(path).toBe(queryPath);
    if ('batch' in body) {
      this.db.sqlite.exec('BEGIN IMMEDIATE');
      try { const result = body.batch.map(x => this.execute(x)); this.db.sqlite.exec('COMMIT'); return result; }
      catch (error) { this.db.sqlite.exec('ROLLBACK'); throw error; }
    }
    return [this.execute(body as Statement)];
  }
  async request(method: string, path: string, body: unknown, query: { timestamp: string }) {
    expect(method).toBe('POST'); expect(path).toBe(restorePath); expect(body).toBeUndefined();
    expect(query).toEqual({ timestamp: new Date(NOW * 1000).toISOString() });
    expect(this.restoreCalls).toBe(0); expect(this.text('SCANS_ENABLED')).toBe('false');
    expect(this.text('RECOVERY_LOCK')).toMatch(/^[a-f0-9-]+:[a-f0-9]{64}$/);
    this.restoreCalls++;
    this.db.sqlite.close();
    copyFileSync(this.snapshot, this.live);
    expect(digest(readFileSync(this.live))).toBe(digest(readFileSync(this.snapshot)));
    this.db = new SqliteD1(this.live, false); // Reopen the actual earlier file, no seed/reset.
    this.db.sqlite.exec('PRAGMA synchronous=OFF');
    return { result: {} };
  }
}

it('actually rewinds a disposable local SQLite file, preserves the checkpoint and refuses both newer Queue replays', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tallyman-recovery-rehearsal-'));
  const api = new LocalRecoveryTransport(root);
  const forbiddenFetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('external network forbidden in isolated rehearsal'));
  const actualClock = vi.spyOn(Date, 'now').mockReturnValue((NOW + 180) * 1000);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    let repository = new TallymanRepository(api.db.asD1());
    const messages: JobMessage[] = [];
    const env = (enabled: boolean, lock?: string): Env => ({ DB: api.db.asD1(),
      JOBS: { sendBatch: async (items: Iterable<{body: JobMessage}>) => { messages.push(...Array.from(items, x => x.body)); } } as unknown as Queue<JobMessage>,
      ASSETS: { fetch: vi.fn() } as unknown as Fetcher, ENVIRONMENT: 'staging', PROVIDER_MODE: 'fixture', FIXTURE_SCENARIO: 'ranked',
      LOCAL_IDENTITY: 'false', SCANS_ENABLED: enabled ? 'true' : 'false', STAGING_BENCHMARK_UNTIL: String(NOW + 1800),
      ACCESS_ISSUER: 'https://fixture.cloudflareaccess.com', ACCESS_AUDIENCE: 'fixture-audience', APPLICATION_VERSION: 'fictional-recovery-test',
      ...(lock ? { RECOVERY_LOCK: lock } : {}) });
    const configure = async (name: string) => {
      const config = configFixture(); config.business.id = `${name}-business`; config.keywords = ['synthetic'];
      config.grid.excludedPointIndexes = Array.from({length: 48}, (_, i) => i + 1);
      await repository.importConfig(config, { id: `${name}-config`, revision: 1, sourceCommit: 'abcdef123456', createdAt: NOW - 2 });
      await repository.setBusinessEnabled(config.business.id, true, NOW - 1);
      await repository.activateConfig({ businessId: config.business.id, configId: `${name}-config`, nextSlot: '2027-01-06', nextDueAt: NOW, now: NOW - 1 });
    };
    const admit = async (name: string, at: number) => {
      expect(await repository.admitScan({id: `${name}-scan`, businessId: `${name}-business`, configId: `${name}-config`,
        phase: 'development', now: at, scheduledAt: NOW, scheduleSlot: '2027-01-06', hardEnabled: true,
        mode: {kind: 'scheduled', nextSlot: '2027-01-13', nextDueAt: NOW + 604800}})).toMatchObject({admitted: true});
    };
    const deliver = async (body: JobMessage, active: Env, now: number) => {
      const message = { body, ack: vi.fn(), retry: vi.fn() };
      await consumeBatch({ messages: [message] } as unknown as MessageBatch<JobMessage>, active, { now: () => now, repository });
      expect(message.ack).toHaveBeenCalledOnce(); expect(message.retry).not.toHaveBeenCalled();
    };
    await repository.setPaused(false, 'Isolated synthetic recovery rehearsal', NOW - 10);
    await configure('earlier'); await configure('newer');
    await admit('earlier', NOW);
    api.db.sqlite.prepare('VACUUM INTO ?').run(api.snapshot);
    const earlierDigest = digest(readFileSync(api.snapshot));
    expect(api.db.sqlite.prepare('SELECT state,paid_attempts FROM jobs').all()).toEqual([{state:'pending',paid_attempts:0}]);
    await admit('newer', NOW + 120);
    expect(await dispatchPending(repository, env(true), NOW + 180)).toBe(2);
    expect(messages).toHaveLength(2); expect(messages.every(x => x.version === 2)).toBe(true);
    const retainedMessages = structuredClone(messages);
    for (const body of retainedMessages) await deliver(body, env(true), NOW + 180);
    expect(api.db.sqlite.prepare('SELECT state,paid_attempts FROM jobs ORDER BY id').all()).toEqual([
      {state:'succeeded',paid_attempts:1},{state:'succeeded',paid_attempts:1}]);
    const currentDigest = digest(readFileSync(api.live)); expect(currentDigest).not.toBe(earlierDigest);
    actualClock.mockReturnValue((NOW + 600) * 1000); // All local calls awaited; no remaining invocation or timer.
    const operations = new RemoteOperations({api, accountId: account, manifest, now: () => NOW + 600});
    const checkpoint = await operations.prepareRecovery();
    expect(checkpoint.payload.evidence).toHaveLength(2); expect(checkpoint.payload.slots).toHaveLength(2);
    const bytes = Buffer.from(JSON.stringify(checkpoint) + '\n'), a = join(root,'checkpoint.json'), b = join(root,'checkpoint-copy.json');
    writeFileSync(a, bytes, {mode:0o600,flag:'wx'}); writeFileSync(b, bytes, {mode:0o600,flag:'wx'});
    expect(readFileSync(a)).toEqual(readFileSync(b)); validateCheckpoint(JSON.parse(readFileSync(b,'utf8')),manifest);
    await operations.restore(checkpoint,{timestamp:new Date(NOW*1000).toISOString(),checkpointRetained:true,quiescenceVerified:true});
    expect(api.restoreCalls).toBe(1); expect(digest(readFileSync(api.snapshot))).toBe(earlierDigest);
    expect(api.db.sqlite.prepare('SELECT state,paid_attempts FROM jobs').all()).toEqual([{state:'pending',paid_attempts:0}]);
    expect(api.db.sqlite.prepare('SELECT active FROM recovery_control').get()?.active).toBe(0); // Actually rewound.
    repository = new TallymanRepository(api.db.asD1());
    const initialChanges = api.db.sqlite.prepare('SELECT total_changes() AS n').get()?.n;
    for (const body of retainedMessages) await deliver(body,env(false,api.text('RECOVERY_LOCK')),NOW+600);
    expect(api.db.sqlite.prepare('SELECT total_changes() AS n').get()?.n).toBe(initialChanges);
    expect(await operations.inspectRecovery(checkpoint)).toMatchObject({foreignKeys:[],integrity:[{quick_check:'ok'}]});
    await operations.applyRecoveryBarrier(checkpoint); await operations.completeRecovery(checkpoint,true);
    expect(api.text('SCANS_ENABLED')).toBe('false'); expect(api.text('RECOVERY_LOCK')).toBe('clear');
    expect(api.db.sqlite.prepare('SELECT scans_paused FROM operational_control').get()?.scans_paused).toBe(1);
    expect(api.db.sqlite.prepare('SELECT COUNT(*) AS n FROM recovery_evidence').get()?.n).toBe(2);
    expect(api.db.sqlite.prepare('SELECT COUNT(*) AS n FROM recovery_slots').get()?.n).toBe(2);
    const preservedEvidence = () => api.db.sqlite.prepare(`SELECT job_id AS id,scan_id,prior_state AS state,started_at,provider_task_id
      FROM recovery_evidence ORDER BY job_id`).all();
    const preservedSlots = () => api.db.sqlite.prepare('SELECT business_id,schedule_slot FROM recovery_slots ORDER BY business_id,schedule_slot').all();
    expect(preservedEvidence()).toEqual(checkpoint.payload.evidence);
    expect(preservedSlots()).toEqual(checkpoint.payload.slots);
    expect(api.db.sqlite.prepare("SELECT SUM(amount_microusd) AS n FROM recovery_reservations WHERE kind='phase'").get()?.n).toBe(2500);
    expect(api.db.sqlite.prepare("SELECT SUM(amount_microusd) AS n FROM recovery_reservations WHERE kind='month'").get()?.n).toBe(2500);
    expect(api.db.sqlite.prepare('SELECT SUM(reserved_microusd) AS n FROM scans').get()?.n).toBe(2500);
    expect(api.db.sqlite.prepare('SELECT state,paid_attempts FROM jobs').all()).toEqual([{state:'cancelled',paid_attempts:0}]);
    // Model a later resumed application locally only; the real worker's
    // terminal/missing-job protections must refuse previously paid hints.
    await repository.setPaused(false,'Isolated synthetic future resume',NOW+601);
    const noReplay = vi.fn(async () => { throw new Error('unexpected duplicate provider attempt'); });
    for (const body of retainedMessages) {
      const message = {body,ack:vi.fn(),retry:vi.fn()};
      await consumeBatch({messages:[message]} as unknown as MessageBatch<JobMessage>,env(true),{now:()=>NOW+601,repository,collect:noReplay});
      expect(message.ack).toHaveBeenCalledOnce();expect(message.retry).not.toHaveBeenCalled();
    }
    expect(noReplay).not.toHaveBeenCalled(); expect(forbiddenFetch).not.toHaveBeenCalled();
    expect(api.db.sqlite.prepare('SELECT state,paid_attempts FROM jobs').all()).toEqual([{state:'cancelled',paid_attempts:0}]);
    expect(api.db.sqlite.prepare('SELECT COUNT(*) n FROM recovery_evidence').get()?.n).toBe(2);
    expect(api.db.sqlite.prepare('SELECT COUNT(*) n FROM recovery_slots').get()?.n).toBe(2);
    expect(preservedEvidence()).toEqual(checkpoint.payload.evidence);expect(preservedSlots()).toEqual(checkpoint.payload.slots);
    expect(readFileSync(a)).toEqual(bytes);expect(readFileSync(b)).toEqual(bytes);
  } finally { log.mockRestore(); actualClock.mockRestore(); forbiddenFetch.mockRestore(); api.db.sqlite.close(); rmSync(root,{recursive:true,force:true}); }
}, 60000);
