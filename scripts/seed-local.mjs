// Synthetic data only. The command is fixed to the local emulator and cannot target Cloudflare.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { prepareConfig } from '../src/db/config.ts';

const now = Math.floor(Date.now() / 1000);
const fixture = JSON.parse(readFileSync('docs/design/contracts/pilot.example.json', 'utf8'));
fixture.business = { id: 'synthetic-kitchen', name: 'Demo Kitchen (synthetic)', target: { kind: 'place_id', value: 'fixture-place-id' }, centre: { latitude: -36.86, longitude: 174.76 }, identityProvenance: 'Synthetic local demonstration only' };
fixture.keywords = ['dumplings', 'bao buns', 'chinese takeaway'];
const prepared = await prepareConfig(fixture, { id: 'fixture-v1', revision: 1, sourceCommit: 'abcdef123456', createdAt: now });
const sqlValue = value => value === null ? 'NULL' : typeof value === 'number' ? String(value) : `'${String(value).replaceAll("'", "''")}'`;
const row = values => values.map(sqlValue).join(',');
const statements = [
  `INSERT OR IGNORE INTO businesses(id,name,enabled) VALUES (${row([fixture.business.id, fixture.business.name, 0])})`,
  `INSERT OR IGNORE INTO configs(id,business_id,revision,config_json,source_commit,created_at) VALUES (${row([prepared.id, fixture.business.id, 1, JSON.stringify(fixture), prepared.sourceCommit, now])})`,
  ...prepared.keywords.map(k => `INSERT OR IGNORE INTO keywords(id,config_id,term,series_key) VALUES (${row([k.id, prepared.id, k.term, k.seriesKey])})`),
  ...prepared.points.map(p => `INSERT OR IGNORE INTO grid_points VALUES (${row([prepared.id, p.pointIndex, p.row, p.column, p.latitude, p.longitude])})`),
];
for (const [id, time, complete] of [['fixture-complete', now - 6 * 86400, true], ['fixture-partial', now - 3600, false]]) {
  const month = new Date(time * 1000).toISOString().slice(0, 7);
  statements.push(`INSERT OR IGNORE INTO monthly_budgets VALUES (${row([month, 5000000, 'fixture'])})`);
  statements.push(`INSERT OR IGNORE INTO scans(id,business_id,config_id,schedule_slot,scheduled_at,budget_month,spend_phase,expected_jobs,unit_reservation_microusd,reserved_microusd,state,created_at,deadline_at)
    SELECT ${row([id,fixture.business.id,prepared.id,`manual:${id}`,time,month,'development',prepared.expectedJobs,2500,prepared.expectedJobs*2500,'planned',time,time+86400])} WHERE NOT EXISTS(SELECT 1 FROM scans WHERE id=${sqlValue(id)})`);
  statements.push(`INSERT OR IGNORE INTO jobs(id,scan_id,config_id,keyword_id,point_index)
    SELECT ${sqlValue(id)}||':'||k.id||':'||p.point_index,${sqlValue(id)},k.config_id,k.id,p.point_index FROM keywords k JOIN grid_points p ON p.config_id=k.config_id WHERE k.config_id=${sqlValue(prepared.id)}`);
  statements.push(`UPDATE jobs SET paid_attempts=1,started_at=${time},finished_at=${time+120},provider_task_id='fixture-task',
    state=CASE WHEN ${complete ? '1' : '0'}=0 AND point_index%7=0 THEN 'unknown' WHEN ${complete ? '1' : '0'}=0 AND point_index%11=0 THEN 'failed' ELSE 'succeeded' END,
    outcome=CASE WHEN ${complete ? '1' : '0'}=0 AND (point_index%7=0 OR point_index%11=0) THEN NULL WHEN point_index%21=20 THEN 'not_found' ELSE 'ranked' END,
    rank=CASE WHEN ${complete ? '1' : '0'}=0 AND (point_index%7=0 OR point_index%11=0) THEN NULL WHEN point_index%21=20 THEN NULL ELSE point_index%21+1 END,
    observed_at=CASE WHEN ${complete ? '1' : '0'}=0 AND (point_index%7=0 OR point_index%11=0) THEN NULL ELSE ${time+120} END
    WHERE scan_id=${sqlValue(id)} AND paid_attempts=0`);
  statements.push(`UPDATE scans SET state=${sqlValue(complete ? 'complete' : 'partial')},finished_at=${time+120} WHERE id=${sqlValue(id)} AND state='planned'`);
}
const result = spawnSync('node_modules/.bin/cf', ['d1', 'raw', '00000000-0000-4000-8000-000000000001', '--local', '--mode', 'fixture', '--sql', statements.join(';')], { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 });
if (result.status !== 0) { console.error('Local fixture import failed. Run npm run db:local first. No remote database was accessed.'); process.exitCode = 1; }
else console.log('Loaded synthetic local grids: one complete and one partial. Collection remains paused.');
