// Protected GitHub adapter. Private authorization remains in D1; nothing private is uploaded.
import { join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, isMain, trustedContext } from '../release/common.mjs';
import { verifyProtection } from '../release/protection.mjs';
import { verifyArtifact } from '../release/artifact.mjs';

const repository = 'niobium-nz/tallyman';
const root = fileURLToPath(new URL('../..', import.meta.url));
const numeric = value => typeof value === 'string' && /^[1-9][0-9]{0,29}$/.test(value);
const apiId = (value, expected) => Number.isSafeInteger(value) && value > 0 && String(value) === expected;
const checked = (value, code = 'calibration_github_source_invalid') => check(value, code);

function inputs(env) {
  const workflow = trustedContext(env);
  checked(env.GITHUB_EVENT_NAME === 'workflow_dispatch' &&
    env.GITHUB_WORKFLOW_REF === `${repository}/.github/workflows/calibration-secret.yml@refs/heads/main`,
  'calibration_github_context_invalid');
  checked(typeof env.CALIBRATION_APPROVAL_ID === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(env.CALIBRATION_APPROVAL_ID) &&
    numeric(env.CALIBRATION_RELEASE_RUN_ID) && numeric(env.CALIBRATION_RELEASE_RUN_ATTEMPT) &&
    env.CALIBRATION_RELEASE_RUN_ID !== workflow.runId, 'calibration_github_input_invalid');
  return { workflow, approvalId: env.CALIBRATION_APPROVAL_ID,
    expectedRelease: { commit: workflow.commit, runId: env.CALIBRATION_RELEASE_RUN_ID, runAttempt: env.CALIBRATION_RELEASE_RUN_ATTEMPT } };
}

/** Checks only GitHub metadata. Called before download, and again before protected sync. */
export async function verifySourceRelease({ env = process.env, fetcher = fetch } = {}) {
  const value = inputs(env), { expectedRelease } = value;
  await verifyProtection({ environment: 'production', token: env.GH_TOKEN, fetcher, context: env });
  const get = async path => {
    let response;
    try {
      response = await fetcher(`https://api.github.com/repos/${repository}/${path}`, {
        headers: { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
        redirect: 'error', signal: AbortSignal.timeout(15000) });
    } catch { checked(false, 'calibration_github_source_unavailable'); }
    checked(response?.ok, 'calibration_github_source_unavailable');
    try { return await response.json(); } catch { checked(false, 'calibration_github_source_unavailable'); }
  };
  const main = await get('branches/main');
  checked(main.name === 'main' && main.commit?.sha === expectedRelease.commit);
  const workflow = await get('actions/workflows/release.yml');
  checked(Number.isSafeInteger(workflow.id) && workflow.id > 0 && workflow.name === 'Release' &&
    workflow.path === '.github/workflows/release.yml' && workflow.state === 'active');
  const run = await get(`actions/runs/${expectedRelease.runId}`);
  checked(apiId(run.id, expectedRelease.runId) && apiId(run.run_attempt, expectedRelease.runAttempt) &&
    run.workflow_id === workflow.id && run.name === 'Release' && run.path === '.github/workflows/release.yml' &&
    run.status === 'completed' && run.conclusion === 'success' && run.head_branch === 'main' &&
    run.head_sha === expectedRelease.commit && ['push', 'workflow_dispatch'].includes(run.event) &&
    run.repository?.full_name === repository && run.head_repository?.full_name === repository);
  const artifactName = `tallyman-release-${expectedRelease.commit}-${expectedRelease.runAttempt}`;
  const listing = await get(`actions/runs/${expectedRelease.runId}/artifacts?per_page=100`);
  checked(Number.isSafeInteger(listing.total_count) && listing.total_count > 0 && listing.total_count <= 100 &&
    Array.isArray(listing.artifacts) && listing.artifacts.length === listing.total_count);
  const matches = listing.artifacts.filter(artifact => artifact.name === artifactName);
  checked(matches.length === 1 && matches[0].expired === false && Number.isSafeInteger(matches[0].id) && matches[0].id > 0);
  return { ...value, artifactName };
}

/** Code-only dependencies support offline tests; the CLI accepts no adapters or file inputs. */
export async function runGitHubSecretSync({ operation = 'sync', env = process.env, fetcher = fetch, artifactDir,
  lockfile = join(root, 'package-lock.json'), loadContext, sync } = {}) {
  checked(['preflight', 'sync'].includes(operation), 'calibration_github_command_invalid');
  if (operation === 'preflight') checked(!Object.keys(env).some(key => key.startsWith('DATAFORSEO')),
    'calibration_github_preflight_secret_present');
  const verified = await verifySourceRelease({ env, fetcher });
  if (artifactDir === undefined) {
    checked(typeof env.RUNNER_TEMP === 'string' && isAbsolute(env.RUNNER_TEMP), 'calibration_github_temp_invalid');
    artifactDir = join(env.RUNNER_TEMP, 'tallyman-calibration-release');
  }
  await verifyArtifact({ artifactDir, lockfile, context: verified.expectedRelease });
  if (!loadContext || operation === 'sync' && !sync) {
    const handoff = await import('./handoff.mjs');
    loadContext ??= handoff.loadSecretSyncContext;
    sync ??= handoff.syncCalibrationSecret;
  }
  const options = { artifactDir, lockfile, approvalId: verified.approvalId, env, workflow: verified.workflow,
    sourceRelease: { runId: verified.expectedRelease.runId, runAttempt: verified.expectedRelease.runAttempt } };
  const context = await loadContext(options);
  checked(['commit', 'runId', 'runAttempt'].every(key => context.release?.[key] === verified.expectedRelease[key]),
    'calibration_github_authorized_release_mismatch');
  if (operation === 'preflight') return { ok: true, operation: 'calibration_secret_sync_preflight', authorized: true,
    scansPaused: true, workerHardOff: true };
  const result = await sync(options);
  checked(result?.ok === true && result.secretSynced === true && result.scansPaused === true && result.workerHardOff === true,
    'calibration_github_sync_unconfirmed');
  return { ok: true, operation: 'calibration_secret_sync', secretSynced: true, scansPaused: true, workerHardOff: true };
}

export async function main(argv = process.argv.slice(2), env = process.env, dependencies = {}) {
  try {
    checked(argv.length === 1 && ['verify-source', 'preflight', 'sync'].includes(argv[0]), 'calibration_github_command_invalid');
    const result = argv[0] === 'verify-source'
      ? (await verifySourceRelease({ ...dependencies, env }), { ok: true, operation: 'calibration_secret_sync_source', verified: true })
      : await runGitHubSecretSync({ ...dependencies, operation: argv[0], env });
    console.log(JSON.stringify(result));
    return true;
  } catch {
    console.error(JSON.stringify({ ok: false, operation: 'calibration_secret_sync',
      code: 'secret_sync_failed_review_durable_journals_no_retry' }));
    return false;
  }
}
if (isMain(import.meta) && !(await main())) process.exitCode = 1;
