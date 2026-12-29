import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { CloudflareAPI } from '../infra/cloudflare.mjs';
import { check, isMain, readJSON, reportError, trustedContext, writeJSON } from './common.mjs';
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
export async function inspectDeployment(api, accountId, state, peer, { after = false, commit, clientId, ownerEmail, nowMs = Date.now() } = {}) {
  const account = `/accounts/${accountId}`, workerPath = `${account}/workers/scripts/${state.workerName}`;
  const subscriptions = await api.get(`${account}/subscriptions`);
  check(Array.isArray(subscriptions), 'free_plan_unverified');
  const relevant = subscriptions.filter(item => !['cancelled', 'expired'].includes(item.state) &&
    /workers|teams|zero.?trust|access/i.test(`${item.rate_plan?.id ?? ''} ${item.rate_plan?.public_name ?? ''}`));
  check(relevant.every(item => /free/i.test(`${item.rate_plan?.id ?? ''} ${item.rate_plan?.public_name ?? ''}`) && Number(item.price ?? 0) === 0), 'paid_plan');
  const domain = (await api.list(`${account}/workers/domains`)).find(item => item.id === state.domain.id);
  check(domain?.hostname === state.hostname && domain.service === state.workerName, 'domain_binding_mismatch');
  const app = await api.get(`${account}/access/apps/${state.access.applicationId}`);
  check(app.domain === state.hostname && app.type === 'self_hosted' && app.aud === state.access.audience &&
    (!app.self_hosted_domains?.length || (app.self_hosted_domains.length === 1 && app.self_hosted_domains[0] === state.hostname)) &&
    !app.destinations?.length, 'access_application_mismatch');
  check(state.access.servicePolicyId && clientId, 'missing_machine_access_policy');
  const policies = await api.list(`${account}/access/apps/${state.access.applicationId}/policies`);
  const policy = policies.find(item => item.id === state.access.policyId);
  const machine = policies.find(item => item.id === state.access.servicePolicyId);
  check(policies.length === 2 && policy && machine, 'access_policy_set_mismatch');
  check(typeof ownerEmail === 'string' && ownerEmail.length > 0 && policy.decision === 'allow' && policy.precedence === 1 &&
    JSON.stringify(policy.include) === JSON.stringify([{ email: { email: ownerEmail } }]) &&
    !policy.exclude?.length && !policy.require?.length, 'access_owner_policy_mismatch');
  const tokens = (await api.list(`${account}/access/service_tokens`)).filter(token => token.client_id === clientId);
  check(tokens.length === 1 && idPattern.test(tokens[0].id) && tokens[0].enabled === true && !tokens[0].leak_reported_at &&
    (tokens[0].duration === 'forever' || Date.parse(tokens[0].expires_at) > nowMs), 'access_service_token_inactive');
  check(machine.name === `${state.workerName}-machine` && machine.decision === 'non_identity' && machine.precedence === 2 &&
    JSON.stringify(machine.include) === JSON.stringify([{ service_token: { token_id: tokens[0].id } }]) &&
    !machine.exclude?.length && !machine.require?.length, 'access_machine_policy_mismatch');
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
  return { workerPath, secretNames: settings.bindings.filter(binding => binding.type === 'secret_text').map(binding => binding.name).sort(),
    hardOff: textBinding(settings, 'SCANS_ENABLED') === 'false', version: await currentVersion(api, workerPath) };
}

/** Injection points are for offline tests. CLI mode always installs the real adapters. */
export async function deployRelease({ state, peer, release, artifactDir, outputDir, context, lockfile, accountId, api,
  cli = runCf, smoke = smokeReadOnly, wait = sleep, now = () => Math.floor(Date.now() / 1000), privateFile,
  clientId, clientSecret, ownerEmail, inspect = inspectDeployment }) {
  check(clientId?.trim() && clientSecret?.trim(), 'missing_access_smoke_credentials');
  const query = (sql, params) => d1Query(api, accountId, state.database.id, sql, params);
  const snapshot = await inspect(api, accountId, state, peer, { clientId, ownerEmail });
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
    state: 'preparing', scansPaused: snapshot.hardOff, rollback: 'manual schema-compatible Worker rollback only; never automatic D1 restore' };
  const persist = async () => {
    // File is mode 0600 and excluded from GitHub artifacts. D1 provides private
    // durability once its audit table exists; this is not an independent backup.
    await writeJSON(privateFile, record);
    if (auditAvailable) await query(`INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json) VALUES(?,'release_record','release',?,?)
      ON CONFLICT(id) DO UPDATE SET created_at=excluded.created_at,details_json=excluded.details_json`,
    [`release-${context.runId}-${context.runAttempt}-${state.environment}`, now(), JSON.stringify(record)]);
  };
  try {
    await pause();
    if (has('jobs')) {
      for (let attempt = 0; attempt < 4; attempt++) {
        const rows = await query("SELECT SUM(CASE WHEN state='request_started' THEN 1 ELSE 0 END) AS active,SUM(CASE WHEN state='unknown' THEN 1 ELSE 0 END) AS unknown FROM jobs WHERE state IN ('request_started','unknown')");
        record.outstanding = { requestStarted: Number(rows[0]?.active ?? 0), unknown: Number(rows[0]?.unknown ?? 0) };
        if (record.outstanding.requestStarted === 0) break;
        check(attempt < 3, 'provider_request_still_active');
        await wait(10000);
      }
    }
    const bookmark = await api.get(`/accounts/${accountId}/d1/database/${state.database.id}/time_travel/bookmark`);
    check(typeof bookmark.bookmark === 'string' && bookmark.bookmark.length > 0 && bookmark.bookmark.length <= 200, 'time_travel_bookmark_unavailable');
    record.bookmark = bookmark.bookmark; record.state = 'before_migrations'; await persist();
    await prepareArtifact({ artifactDir, outputDir, context, lockfile, state });
    await inspect(api, accountId, state, peer, { clientId, ownerEmail });
    await cli(['d1', 'migrations', 'apply', state.database.id, '--dir', resolve(artifactDir, 'migrations'), '--mode', 'fixture']);
    canPause = true; auditAvailable = true;
    await pause();
    record.state = 'migrated'; await persist();
    await inspect(api, accountId, state, peer, { clientId, ownerEmail });
    // Keep the tested fixture build context. Target bindings are metadata only.
    await cli(['deploy', '--prebuilt', '--provision=false', '--mode', 'fixture']);
    const deployed = await inspect(api, accountId, state, peer, { after: true, commit: release.commit, clientId, ownerEmail });
    check(JSON.stringify(deployed.secretNames) === JSON.stringify(snapshot.secretNames), 'secret_binding_set_changed');
    record.deployedVersion = deployed.version; record.state = 'deployed'; await persist();
    const smokeResult = await smoke({ state, release, artifactDir, clientId, clientSecret });
    await pause();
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
      clientId: process.env.ACCESS_SERVICE_TOKEN_ID, clientSecret: process.env.ACCESS_SERVICE_TOKEN_SECRET });
    await writeJSON(join('.cloudflare/release', environment, 'receipt.json'), receipt);
    console.log(JSON.stringify(receipt));
  } catch (error) { reportError(error); }
}
