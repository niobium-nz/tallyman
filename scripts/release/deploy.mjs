import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { CloudflareAPI } from '../infra/cloudflare.mjs';
import { coversExactHostname } from '../infra/access-host.mjs';
import { freePlanStatus } from '../infra/free-plans.mjs';
import { monitorInputValid, resolveMachineTokens, machinePolicyMatches } from '../infra/machine-access.mjs';
import { ownedConsumer, comparableConsumer } from '../infra/queue-consumer.mjs';
import { isDeepStrictEqual } from 'node:util';
import { check, isMain, readJSON, ReleaseError, reportError, trustedContext, writeJSON } from './common.mjs';
import { CF_VERSION, loadManifests, prepareArtifact, verifyArtifact, verifyStageReceipt } from './artifact.mjs';
import { runCf } from './cli.mjs';
import { smokeReadOnly } from './smoke.mjs';
import { verifyProtection } from './protection.mjs';

const pauseSQL = "UPDATE operational_control SET scans_paused=1,reason='Release deployment',updated_at=? WHERE id=1";
const idPattern = /^[a-zA-Z0-9-]{8,128}$/;
const sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms));
const textBinding = (settings, name) => settings.bindings?.find(binding => binding.name === name && binding.type === 'plain_text')?.text;

export function deploymentCredentials(env) {
  check(/^[a-f0-9]{32}$/i.test(env.CLOUDFLARE_ACCOUNT_ID ?? '') && env.CLOUDFLARE_API_TOKEN?.trim(), 'missing_cloudflare_credentials');
  const ownerEmail = env.TALLYMAN_ACCESS_EMAILS?.trim().toLowerCase();
  check(typeof ownerEmail === 'string' && ownerEmail.length <= 254 &&
    /^[a-z0-9.!#$%&'+/=?^_`{|}~-]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(ownerEmail) &&
    !ownerEmail.startsWith('.') && !ownerEmail.includes('..') && !ownerEmail.includes('.@'), 'invalid_owner_identity');
  return { accountId: env.CLOUDFLARE_ACCOUNT_ID, token: env.CLOUDFLARE_API_TOKEN, ownerEmail };
}
export async function d1Query(api, accountId, databaseId, sql, params = []) {
  const result = await api.write('POST', `/accounts/${accountId}/d1/database/${databaseId}/query`, { sql, params });
  check(Array.isArray(result) && result.length === 1 && result[0].success === true && Array.isArray(result[0].results), 'invalid_d1_response');
  return result[0].results;
}
async function currentVersion(api, workerPath) {
  const result = await api.get(`${workerPath}/deployments`);
  const deployments = result.deployments;
  check(Array.isArray(deployments) && deployments.length > 0, 'worker_version_unavailable');
  const newest = [...deployments].sort((a, b) => String(b.created_on).localeCompare(String(a.created_on)))[0];
  check(newest.versions?.length === 1 && newest.versions[0].percentage === 100 && idPattern.test(newest.versions[0].version_id), 'worker_traffic_split');
  return newest.versions[0].version_id;
}
// Read-only check for the ordinary sealed release; Queue pause itself belongs
// to the fixture and calibration protocols and is not required to be true/false
// here. A paused fixture Queue remains legitimate. Never create, repair or
// select a different consumer through this path.
const RELEASE_QUEUE_SETTINGS = Object.freeze({ batch_size: 1, max_wait_time_ms: 1000, max_concurrency: 2, max_retries: 3, retry_delay: 60 });
export async function inspectReleaseQueue(api, accountId, state) {
  const path = `/accounts/${accountId}/queues/${state.queue.id}`;
  const queue = await api.get(path), consumers = await api.list(`${path}/consumers`);
  const producer = queue?.producers?.[0];
  check(queue?.queue_id === state.queue.id && queue.queue_name === state.queue.name &&
    queue.settings?.delivery_delay === 0 && queue.settings.message_retention_period === 86400 &&
    Array.isArray(queue.producers) && queue.producers.length === 1 &&
    producer?.type === 'worker' && producer.script === state.workerName &&
    (!Object.hasOwn(producer, 'script_name') || producer.script_name === state.workerName) &&
    (!Object.hasOwn(producer, 'service') || producer.service === state.workerName) &&
    (queue.producers_total_count === undefined || queue.producers_total_count === 1) &&
    (queue.consumers_total_count === undefined || queue.consumers_total_count === 1) &&
    Array.isArray(consumers) && consumers.length === 1, 'release_queue_ownership_mismatch');
  const consumer = consumers[0];
  const bounded = row => ownedConsumer(row, state) &&
    Object.entries(RELEASE_QUEUE_SETTINGS).every(([key, value]) => row.settings?.[key] === value);
  check(bounded(consumer), 'release_queue_consumer_mismatch');
  if (queue.consumers !== undefined) check(Array.isArray(queue.consumers) && queue.consumers.length === 1 &&
    bounded(queue.consumers[0]) && isDeepStrictEqual(comparableConsumer(queue.consumers[0], state),
      comparableConsumer(consumer, state)), 'release_queue_consumer_mismatch');
  return consumer.consumer_id;
}
export async function inspectDeployment(api, accountId, state, peer, { after = false, commit, clientId, monitoringClientId, ownerEmail, nowMs = Date.now(), queueAudit = false, previousVersionAudit = false } = {}) {
  const account = `/accounts/${accountId}`, workerPath = `${account}/workers/scripts/${state.workerName}`;
  const plan = freePlanStatus(await api.get(`${account}/subscriptions`));
  check(plan === 'verified', plan);
  const domain = (await api.list(`${account}/workers/domains`)).find(item => item.id === state.domain.id);
  check(domain?.hostname === state.hostname && domain.service === state.workerName, 'domain_binding_mismatch');
  const app = await api.get(`${account}/access/apps/${state.access.applicationId}`);
  check(coversExactHostname(app, state.hostname) && app.aud === state.access.audience, 'access_application_mismatch');
  check(state.access.servicePolicyId && clientId, 'missing_machine_access_policy');
  const policies = await api.list(`${account}/access/apps/${state.access.applicationId}/policies`);
  const policy = policies.find(item => item.id === state.access.policyId);
  const machine = policies.find(item => item.id === state.access.servicePolicyId);
  check(policies.length === 2 && policy && machine, 'access_policy_set_mismatch');
  check(typeof ownerEmail === 'string' && ownerEmail.length > 0 && policy.decision === 'allow' && policy.precedence === 1 &&
    JSON.stringify(policy.include) === JSON.stringify([{ email: { email: ownerEmail } }]) &&
    !policy.exclude?.length && !policy.require?.length, 'access_owner_policy_mismatch');
  check(monitorInputValid(state.environment, clientId, monitoringClientId), 'access_machine_policy_mismatch');
  const resolved = resolveMachineTokens(await api.list(`${account}/access/service_tokens`), state.environment,
    clientId, monitoringClientId, nowMs);
  check(!resolved.error, 'access_service_token_inactive');
  check(machinePolicyMatches(machine, state, resolved.tokens.map(token => token.id)), 'access_machine_policy_mismatch');
  // Never print identities, change an allowlist or add a bypass policy.
  const settings = await api.get(`${workerPath}/settings`);
  check(!settings.bindings?.some(binding => binding.name === 'RECOVERY_LOCK' &&
    (binding.type !== 'plain_text' || !['', 'clear'].includes(binding.text))), 'recovery_lock_active');
  const db = settings.bindings?.find(binding => binding.name === 'DB'), queue = settings.bindings?.find(binding => binding.name === 'JOBS');
  check(db?.type === 'd1' && db.id === state.database.id && queue?.type === 'queue' && queue.queue_name === state.queue.name, 'deployment_binding_mismatch');
  check(!settings.bindings?.some(binding => binding.id === peer.database.id || binding.queue_name === peer.queue.name), 'cross_environment_binding');
  check(state.environment !== 'staging' || !settings.bindings?.some(binding => binding.name.startsWith('DATAFORSEO_')), 'staging_provider_secret');
  const subdomain = await api.get(`${workerPath}/subdomain`);
  check(subdomain.enabled === false && subdomain.previews_enabled === false, 'unprotected_worker_hostname');
  if (after) {
    check(textBinding(settings, 'SCANS_ENABLED') === 'false' && textBinding(settings, 'LOCAL_IDENTITY') === 'false' &&
      textBinding(settings, 'ENVIRONMENT') === state.environment && textBinding(settings, 'APPLICATION_VERSION') === commit &&
      textBinding(settings, 'PROVIDER_MODE') === (state.environment === 'production' ? 'live' : 'fixture') &&
      textBinding(settings, 'ACCESS_ISSUER') === state.access.issuer && textBinding(settings, 'ACCESS_AUDIENCE') === state.access.audience,
    'deployed_binding_mismatch');
    const result = await api.get(`${workerPath}/schedules`);
    const schedules = result.schedules ?? result;
    check(Array.isArray(schedules) && schedules.length === 0, 'unexpected_cron_activation');
  }
  const queueConsumerId = queueAudit ? await inspectReleaseQueue(api, accountId, state) : undefined;
  const version = await currentVersion(api, workerPath);
  let previousApplicationVersion = null, previousMaintenance = false;
  if (previousVersionAudit) {
    // Read only the exact active version, never a listed latest upload. The
    // current settings must agree; ambiguous metadata cannot qualify a retry.
    const detail = await api.get(`${workerPath}/versions/${version}`);
    check(detail?.id === version && Array.isArray(detail.resources?.bindings), 'previous_application_version_unverified');
    const binding = bindings => {
      const matches = bindings.filter(item => item?.name === 'APPLICATION_VERSION');
      const row = matches[0];
      return matches.length === 1 && row.type === 'plain_text' && typeof row.text === 'string' &&
        /^[a-f0-9]{40}$/.test(row.text) ? row.text : null;
    };
    const current = binding(settings.bindings), active = binding(detail.resources.bindings);
    check(current === active, 'previous_application_version_unverified');
    previousApplicationVersion = active;
    // Bootstrap-shaped predecessor: the exact five bindings must match the
    // active version and current settings. This identifies binding shape,
    // not the predecessor's code; only the exact denying HTTP response can
    // warrant a bounded read-only wait, never acceptance.
    const expected = { DB: ['d1', 'id', state.database.id], JOBS: ['queue', 'queue_name', state.queue.name],
      SCANS_ENABLED: ['plain_text', 'text', 'false'], ENVIRONMENT: ['plain_text', 'text', state.environment],
      PROVIDER_MODE: ['plain_text', 'text', 'fixture'] };
    const maintenanceBindings = bindings => bindings.length === 5 && Object.entries(expected).every(([name, [type, field, value]]) => {
      const matches = bindings.filter(item => item?.name === name);
      return matches.length === 1 && matches[0].type === type && matches[0][field] === value;
    });
    previousMaintenance = active === null && maintenanceBindings(settings.bindings) && maintenanceBindings(detail.resources.bindings);
  }
  return { workerPath, queueConsumerId, previousApplicationVersion, previousMaintenance, secretNames: settings.bindings.filter(binding => binding.type === 'secret_text').map(binding => binding.name).sort(),
    hardOff: textBinding(settings, 'SCANS_ENABLED') === 'false', version };
}

/** Mirror only cf@1.4.0's unconditional API-origin confirmation predicate.
 * Other native upload guards still run; this does not authorize an upload. */
export async function inspectUploadOrigin(api, accountId, state) {
  let service;
  try { service = await api.get(`/accounts/${accountId}/workers/services/${state.workerName}`); }
  catch { throw new ReleaseError('worker_upload_origin_unverified'); }
  const script = service?.default_environment?.script;
  check(service?.id === state.workerName && script?.id === state.workerName &&
    typeof script.tag === 'string' && script.tag.length > 0 && script.tag.length <= 128 &&
    typeof script.last_deployed_from === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(script.last_deployed_from),
  'worker_upload_origin_unverified');
  check(script.last_deployed_from !== 'api', 'worker_upload_native_confirmation_required');
  return { tag: script.tag, origin: script.last_deployed_from };
}

async function runDeploymentCli(cli, phase, args) {
  try { await cli(args); }
  catch (error) {
    const suffix = error instanceof ReleaseError && error.code === 'cloudflare_cli_timeout' ? 'timeout' :
      error instanceof ReleaseError && error.code === 'cloudflare_cli_output_limit' ? 'output_limit' : 'failed';
    throw new ReleaseError(`cloudflare_${phase}_cli_${suffix}`);
  }
}

/** Injection points are for offline tests. CLI mode always installs the real adapters. */
export async function deployRelease({ state, peer, release, artifactDir, outputDir, context, lockfile, accountId, api,
  cli = runCf, smoke = smokeReadOnly, wait = sleep, now = () => Math.floor(Date.now() / 1000), privateFile,
  clientId, clientSecret, monitoringClientId, ownerEmail, inspect = inspectDeployment, restoration, verifyRestoration }) {
  check(clientId?.trim() && clientSecret?.trim(), 'missing_access_smoke_credentials');
  let restore;
  if (restoration !== undefined) {
    check(typeof verifyRestoration === 'function', 'missing_staging_restoration_verifier');
    check(restoration !== null && typeof restoration === 'object' && !Array.isArray(restoration) &&
      Object.keys(restoration).sort().join(',') === 'id,originalReleaseId,originalReleaseRecord' &&
      typeof restoration.id === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(restoration.id) &&
      state.environment === 'staging' && restoration.originalReleaseId === `release-${context.runId}-${context.runAttempt}-staging` &&
      typeof restoration.originalReleaseRecord === 'string' && restoration.originalReleaseRecord.length <= 65536,
    'invalid_staging_restoration');
    let original;
    try { original = JSON.parse(restoration.originalReleaseRecord); } catch { check(false, 'invalid_staging_restoration_source'); }
    check(original && typeof original === 'object' && !Array.isArray(original) && !Object.hasOwn(original, 'restoration') &&
      original.schemaVersion === 1 && original.environment === 'staging' && original.state === 'passed' && original.scansPaused === true &&
      typeof context.commit === 'string' && /^[a-f0-9]{40}$/.test(context.commit) &&
      typeof context.runId === 'string' && /^\d{1,30}$/.test(context.runId) &&
      typeof context.runAttempt === 'string' && /^\d{1,10}$/.test(context.runAttempt) &&
      original.commit === context.commit && original.commit === release.commit && original.runId === context.runId &&
      original.runAttempt === context.runAttempt && release.runId === context.runId && release.runAttempt === context.runAttempt &&
      typeof original.artifactDigest === 'string' && /^[a-f0-9]{64}$/.test(original.artifactDigest) &&
      original.artifactDigest === release.artifactDigest && typeof original.deployedVersion === 'string' && idPattern.test(original.deployedVersion) &&
      typeof release.bytesDigest === 'string' && /^[a-f0-9]{64}$/.test(release.bytesDigest) &&
      (!Object.hasOwn(original, 'bytesDigest') || original.bytesDigest === release.bytesDigest), 'invalid_staging_restoration_source');
    restore = { id: restoration.id, originalReleaseId: restoration.originalReleaseId, originalReleaseRecord: restoration.originalReleaseRecord };
  }
  const query = (sql, params) => d1Query(api, accountId, state.database.id, sql, params);
  const snapshot = await inspect(api, accountId, state, peer, { clientId, monitoringClientId, ownerEmail, queueAudit: true, previousVersionAudit: true });
  // This native confirmation cannot be answered by a noninteractive release.
  // Refuse before even querying D1, let alone pausing or writing a release record.
  const origin = await inspectUploadOrigin(api, accountId, state);
  const recheckUpload = async () => {
    const observed = await inspect(api, accountId, state, peer, { clientId, monitoringClientId, ownerEmail, queueAudit: true, previousVersionAudit: true });
    const current = await inspectUploadOrigin(api, accountId, state);
    check(observed.queueConsumerId === snapshot.queueConsumerId, 'release_queue_consumer_changed');
    check(observed.previousApplicationVersion === snapshot.previousApplicationVersion &&
      observed.previousMaintenance === snapshot.previousMaintenance, 'previous_application_version_unverified');
    check(observed.version === snapshot.version && current.tag === origin.tag && current.origin === origin.origin,
      'worker_upload_origin_changed');
  };
  const tables = await query("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('operational_control','audit_events','jobs','recovery_control')");
  const has = name => tables.some(table => table.name === name);
  check(has('operational_control') || snapshot.hardOff, 'bootstrap_not_hard_off');
  if (has('recovery_control')) {
    const recovery = await query('SELECT active FROM recovery_control WHERE id=1');
    check(recovery.length === 1 && recovery[0].active === 0, 'recovery_in_progress');
  }
  let canPause = has('operational_control'), auditAvailable = has('audit_events');
  const pause = async () => {
    if (!canPause) return;
    await query(pauseSQL, [now()]);
    const rows = await query('SELECT scans_paused FROM operational_control WHERE id=1');
    check(rows.length === 1 && rows[0].scans_paused === 1, 'release_pause_failed');
    record.scansPaused = true;
  };
  const record = { schemaVersion: 1, environment: state.environment, commit: release.commit,
    artifactDigest: release.artifactDigest, runId: context.runId, runAttempt: context.runAttempt,
    previousVersion: snapshot.version, bookmark: null, outstanding: null, deployedVersion: null,
    lastAttemptedPhase: null, state: 'preparing', scansPaused: snapshot.hardOff, rollback: 'manual schema-compatible Worker rollback only; never automatic D1 restore',
    ...(restore ? { bytesDigest: release.bytesDigest, restoration: restore } : {}) };
  const journalId = restore ? `${restore.originalReleaseId}-restore-${restore.id}` : `release-${context.runId}-${context.runAttempt}-${state.environment}`;
  let priorRecord;
  if (restore) {
    check(snapshot.hardOff && ['operational_control', 'audit_events', 'jobs', 'recovery_control'].every(has), 'restoration_requires_paused_existing_database');
    const original = await query("SELECT details_json FROM audit_events WHERE id=? AND event_type='release_record' AND subject_id='release'", [restore.originalReleaseId]);
    check(original.length === 1 && original[0].details_json === restore.originalReleaseRecord, 'staging_restoration_source_changed');
    const details = JSON.stringify(record);
    // Claim outside the try block: a duplicate or ambiguous claim must not overwrite or retry the existing execution.
    const claimed = await query(`INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
      VALUES(?,'release_record','release',?,CASE WHEN
        EXISTS(SELECT 1 FROM operational_control WHERE id=1 AND scans_paused=1)
        AND EXISTS(SELECT 1 FROM recovery_control WHERE id=1 AND active=0)
        AND EXISTS(SELECT 1 FROM spending_phases WHERE id='development' AND enabled=1)
        AND EXISTS(SELECT 1 FROM spending_phases WHERE id='production' AND enabled=0)
        AND NOT EXISTS(SELECT 1 FROM schedules) AND NOT EXISTS(SELECT 1 FROM businesses WHERE enabled<>0)
        AND NOT EXISTS(SELECT 1 FROM jobs WHERE state IN ('pending','claimed','request_started'))
        AND EXISTS(SELECT 1 FROM audit_events WHERE id=? AND event_type='release_record' AND subject_id='release' AND details_json=?)
        THEN ? ELSE 'staging_restoration_preconditions_failed' END) RETURNING id`,
    [journalId, now(), restore.originalReleaseId, restore.originalReleaseRecord, details]);
    check(claimed.length === 1 && claimed[0].id === journalId, 'staging_restoration_claim_unconfirmed');
    priorRecord = details;
  }
  const persist = async () => {
    // File is mode 0600 and excluded from GitHub artifacts. D1 provides private
    // durability once its audit table exists; this is not an independent backup.
    await writeJSON(privateFile, record);
    if (restore) {
      const details = JSON.stringify(record);
      const rows = await query(`UPDATE audit_events SET created_at=?,details_json=? WHERE id=? AND event_type='release_record'
        AND subject_id='release' AND details_json=? AND json_extract(details_json,'$.state') NOT IN ('passed','failed')
        AND EXISTS(SELECT 1 FROM audit_events source WHERE source.id=? AND source.event_type='release_record'
          AND source.subject_id='release' AND source.details_json=?) RETURNING id`,
      [now(), details, journalId, priorRecord, restore.originalReleaseId, restore.originalReleaseRecord]);
      check(rows.length === 1 && rows[0].id === journalId, 'staging_restoration_journal_changed');
      priorRecord = details;
      return;
    }
    if (auditAvailable) await query(`INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json) VALUES(?,'release_record','release',?,?)
      ON CONFLICT(id) DO UPDATE SET created_at=excluded.created_at,details_json=excluded.details_json`,
    [journalId, now(), JSON.stringify(record)]);
  };
  try {
    if (restore) await writeJSON(privateFile, record);
    await pause();
    if (!restore && has('jobs')) {
      for (let attempt = 0; attempt < 4; attempt++) {
        const rows = await query("SELECT SUM(CASE WHEN state='request_started' THEN 1 ELSE 0 END) AS active,SUM(CASE WHEN state='unknown' THEN 1 ELSE 0 END) AS unknown FROM jobs WHERE state IN ('request_started','unknown')");
        record.outstanding = { requestStarted: Number(rows[0]?.active ?? 0), unknown: Number(rows[0]?.unknown ?? 0) };
        if (record.outstanding.requestStarted === 0) break;
        check(attempt < 3, 'provider_request_still_active');
        await wait(10000);
      }
    }
    if (!restore) {
      const bookmark = await api.get(`/accounts/${accountId}/d1/database/${state.database.id}/time_travel/bookmark`);
      check(typeof bookmark.bookmark === 'string' && bookmark.bookmark.length > 0 && bookmark.bookmark.length <= 200, 'time_travel_bookmark_unavailable');
      record.bookmark = bookmark.bookmark; record.state = 'before_migrations'; await persist();
    }
    const prepared = await prepareArtifact({ artifactDir, outputDir, context, lockfile, state });
    if (restore) check(prepared.artifactDigest === record.artifactDigest && prepared.bytesDigest === record.bytesDigest,
      'staging_restoration_artifact_changed');
    await recheckUpload();
    if (!restore) {
      record.lastAttemptedPhase = 'migration';
      await runDeploymentCli(cli, 'migration', ['d1', 'migrations', 'apply', state.database.id, '--dir', resolve(artifactDir, 'migrations'), '--mode', 'fixture']);
      canPause = true; auditAvailable = true;
      await pause();
    }
    record.state = restore ? 'prepared' : 'migrated'; await persist();
    await recheckUpload();
    // Keep the tested fixture build context. Target bindings are metadata only.
    record.lastAttemptedPhase = 'upload';
    await runDeploymentCli(cli, 'upload', ['deploy', '--prebuilt', '--provision=false', '--mode', 'fixture']);
    const deployed = await inspect(api, accountId, state, peer, { after: true, commit: release.commit, clientId, monitoringClientId, ownerEmail, queueAudit: true });
    check(deployed.queueConsumerId === snapshot.queueConsumerId, 'release_queue_consumer_changed');
    check(JSON.stringify(deployed.secretNames) === JSON.stringify(snapshot.secretNames), 'secret_binding_set_changed');
    record.deployedVersion = deployed.version; record.state = 'deployed'; await persist();
    const smokeResult = await smoke({ state, release, artifactDir, clientId, clientSecret, previousApplicationVersion: snapshot.previousApplicationVersion ?? null, previousMaintenance: snapshot.previousMaintenance === true, wait });
    await pause();
    if (restore) await verifyRestoration({ deployedVersion: record.deployedVersion });
    record.state = 'passed'; record.smokeCoverage = smokeResult.coverage; await persist();
    // Public receipt excludes identities, history, versions and Time Travel bookmarks.
    return { schemaVersion: 1, environment: state.environment, ...context, artifactDigest: release.artifactDigest,
      bytesDigest: release.bytesDigest, schemaVersionExpected: release.schemaVersionExpected,
      result: 'passed', scansPaused: true, smokeCoverage: smokeResult.coverage };
  } catch (error) {
    // Idempotent hard stop only; never replay migrations/deploy or restore D1.
    await pause().catch(() => {});
    record.state = 'failed'; await persist().catch(() => {});
    throw error;
  }
}

if (isMain(import.meta)) {
  try {
    const context = trustedContext(), environment = process.env.TARGET_ENVIRONMENT;
    check(['staging', 'production'].includes(environment), 'invalid_environment');
    await verifyProtection({ environment, token: process.env.GH_TOKEN });
    const credentials = deploymentCredentials(process.env);
    check((await readJSON('node_modules/cf/package.json')).version === CF_VERSION, 'unexpected_cf_version');
    const artifactDir = '.cloudflare/release/artifact', lockfile = 'package-lock.json';
    const release = await verifyArtifact({ artifactDir, lockfile, context });
    if (environment === 'production') await verifyStageReceipt('.cloudflare/release/staging/receipt.json', release);
    const { state, peer } = await loadManifests('infra/environments', environment);
    await mkdir('.cloudflare/output', { recursive: true });
    const receipt = await deployRelease({ state, peer, release, artifactDir, outputDir: '.cloudflare/output/v1', context, lockfile,
      accountId: credentials.accountId, api: new CloudflareAPI(credentials.token), privateFile: `.cloudflare/release/private/${environment}.json`,
      ownerEmail: credentials.ownerEmail,
      clientId: process.env.ACCESS_SERVICE_TOKEN_ID, monitoringClientId: process.env.MONITORING_ACCESS_SERVICE_TOKEN_ID, clientSecret: process.env.ACCESS_SERVICE_TOKEN_SECRET });
    await writeJSON(join('.cloudflare/release', environment, 'receipt.json'), receipt);
    console.log(JSON.stringify(receipt));
  } catch (error) { reportError(error); }
}
