import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, context } from '../release/helpers.mjs';
import { main, runGitHubSecretSync, verifySourceRelease } from '../../scripts/calibration/github-sync.mjs';

const repository = 'niobium-nz/tallyman';
const response = () => ({ ok: true, secretSynced: true, scansPaused: true, workerHardOff: true });
function github() {
  const env = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: repository, GITHUB_REF: 'refs/heads/main',
    GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_SHA: context.commit, GITHUB_RUN_ID: '67890', GITHUB_RUN_ATTEMPT: '2',
    GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/calibration-secret.yml@refs/heads/main`,
    GH_TOKEN: 'synthetic-github-token', CALIBRATION_APPROVAL_ID: 'private-approval',
    CALIBRATION_RELEASE_RUN_ID: context.runId, CALIBRATION_RELEASE_RUN_ATTEMPT: context.runAttempt };
  const config = { name: 'production', deployment_branch_policy: { custom_branch_policies: true },
    protection_rules: [{ type: 'required_reviewers', reviewers: [{ type: 'User', reviewer: { id: 123 } }], prevent_self_review: false }] };
  const branches = { total_count: 1, branch_policies: [{ name: 'main', type: 'branch' }] };
  const main = { name: 'main', commit: { sha: context.commit } };
  const workflow = { id: 77, name: 'Release', path: '.github/workflows/release.yml', state: 'active' };
  const run = { id: Number(context.runId), run_attempt: 1, workflow_id: workflow.id, name: 'Release',
    path: workflow.path, status: 'completed', conclusion: 'success', head_branch: 'main', head_sha: context.commit,
    event: 'push', repository: { full_name: repository }, head_repository: { full_name: repository } };
  const artifacts = { total_count: 1, artifacts: [{ id: 123, expired: false, name: `tallyman-release-${context.commit}-1` }] };
  const seen = [];
  const fetcher = async (url, options) => {
    assert.equal(options.redirect, 'error'); assert.equal(options.headers.Authorization, `Bearer ${env.GH_TOKEN}`);
    assert.equal(options.headers['X-GitHub-Api-Version'], '2022-11-28');
    assert.equal(options.method, undefined); assert.ok(options.signal instanceof AbortSignal);
    const prefix = `https://api.github.com/repos/${repository}/`;
    assert.ok(url.startsWith(prefix)); const path = url.slice(prefix.length); seen.push(path);
    const routes = { 'environments/production': config, 'environments/production/deployment-branch-policies?per_page=100': branches,
      'branches/main': main, 'actions/workflows/release.yml': workflow, [`actions/runs/${context.runId}`]: run,
      [`actions/runs/${context.runId}/artifacts?per_page=100`]: artifacts };
    assert.ok(Object.hasOwn(routes, path), 'unexpected GitHub endpoint'); return Response.json(routes[path]);
  };
  return { env, fetcher, config, branches, main, workflow, run, artifacts, seen };
}
async function setup(t) {
  const f = await fixture(t), g = github(), calls = [];
  const loadContext = async options => { calls.push(['load', options]); return { release: f.release }; };
  const sync = async options => { calls.push(['sync', options]); return response(); };
  return { ...f, ...g, calls, options: { env: g.env, fetcher: g.fetcher, artifactDir: f.artifactDir, lockfile: f.lockfile, loadContext, sync } };
}

test('source verification checks protection, current main, exact Release attempt and named artifact', async () => {
  const s = github(), result = await verifySourceRelease(s);
  assert.deepEqual(result.expectedRelease, context);
  assert.deepEqual(result.workflow, { commit: context.commit, runId: '67890', runAttempt: '2' });
  assert.equal(result.artifactName, s.artifacts.artifacts[0].name);
  assert.deepEqual(s.seen, ['environments/production', 'environments/production/deployment-branch-policies?per_page=100',
    'branches/main', 'actions/workflows/release.yml', `actions/runs/${context.runId}`, `actions/runs/${context.runId}/artifacts?per_page=100`]);
});

for (const [name, change] of [
  ['fork context', s => { s.env.GITHUB_REPOSITORY = 'someone/tallyman'; }],
  ['push context', s => { s.env.GITHUB_EVENT_NAME = 'push'; }],
  ['non-main ref', s => { s.env.GITHUB_REF = 'refs/heads/other'; }],
  ['another workflow', s => { s.env.GITHUB_WORKFLOW_REF = `${repository}/.github/workflows/release.yml@refs/heads/main`; }],
  ['invalid approval', s => { s.env.CALIBRATION_APPROVAL_ID = '../private'; }],
  ['nonnumeric run', s => { s.env.CALIBRATION_RELEASE_RUN_ID = '1;echo secret'; }],
  ['ambiguous numeric attempt', s => { s.env.CALIBRATION_RELEASE_RUN_ATTEMPT = '01'; }],
  ['self-selected sync run', s => { s.env.CALIBRATION_RELEASE_RUN_ID = s.env.GITHUB_RUN_ID; }],
  ['missing reviewer', s => { s.config.protection_rules = []; }],
  ['unprotected branch', s => { s.branches.branch_policies[0].name = '*'; }],
  ['main advanced', s => { s.main.commit.sha = 'b'.repeat(40); }],
  ['other workflow identity', s => { s.run.workflow_id = 78; }],
  ['renamed workflow', s => { s.workflow.name = 'Unreviewed'; }],
  ['disabled workflow', s => { s.workflow.state = 'disabled_manually'; }],
  ['other workflow path', s => { s.run.path = '.github/workflows/unreviewed.yml'; }],
  ['wrong selected run', s => { s.run.id++; }],
  ['stale attempt', s => { s.run.run_attempt++; }],
  ['incomplete run', s => { s.run.status = 'in_progress'; }],
  ['failed run', s => { s.run.conclusion = 'failure'; }],
  ['different branch', s => { s.run.head_branch = 'other'; }],
  ['different commit', s => { s.run.head_sha = 'c'.repeat(40); }],
  ['pull-request run', s => { s.run.event = 'pull_request'; }],
  ['foreign run repository', s => { s.run.repository.full_name = 'someone/tallyman'; }],
  ['foreign source repository', s => { s.run.head_repository.full_name = 'someone/tallyman'; }],
  ['expired artifact', s => { s.artifacts.artifacts[0].expired = true; }],
  ['wrong artifact attempt', s => { s.artifacts.artifacts[0].name = `tallyman-release-${context.commit}-2`; }],
  ['duplicate named artifact', s => { s.artifacts.artifacts.push({ ...s.artifacts.artifacts[0], id: 124 }); s.artifacts.total_count++; }],
  ['truncated inventory', s => { s.artifacts.total_count++; }],
]) test(`${name} cannot reach durable authorization or secret sync`, async t => {
  const s = await setup(t); change(s);
  await assert.rejects(runGitHubSecretSync(s.options)); assert.deepEqual(s.calls, []);
});

test('read-only preflight verifies artifact and durable context without a sync or provider secret', async t => {
  const s = await setup(t);
  assert.deepEqual(await runGitHubSecretSync({ ...s.options, operation: 'preflight' }),
    { ok: true, operation: 'calibration_secret_sync_preflight', authorized: true, scansPaused: true, workerHardOff: true });
  assert.deepEqual(s.calls.map(([name]) => name), ['load']);
  Object.defineProperty(s.env, 'DATAFORSEO_APIKEY_BASE64', { enumerable: true, get() { assert.fail('secret read by preflight'); } });
  await assert.rejects(runGitHubSecretSync({ ...s.options, operation: 'preflight' }), { code: 'calibration_github_preflight_secret_present' });
});

test('sync passes separate source release and sync workflow identities, returns only fixed aggregates', async t => {
  const s = await setup(t);
  Object.defineProperty(s.env, 'DATAFORSEO_APIKEY_BASE64', { enumerable: true, get() { assert.fail('runner read provider secret'); } });
  s.options.sync = async options => { s.calls.push(['sync', options]); return { ...response(), private: 'never print' }; };
  const result = await runGitHubSecretSync(s.options);
  assert.deepEqual(s.calls.map(([name]) => name), ['load', 'sync']);
  for (const [, options] of s.calls) {
    assert.deepEqual(options.sourceRelease, { runId: context.runId, runAttempt: context.runAttempt });
    assert.deepEqual(options.workflow, { commit: context.commit, runId: '67890', runAttempt: '2' });
    assert.equal(options.approvalId, 'private-approval'); assert.equal(options.env, s.env);
    assert.equal(Object.hasOwn(options, 'outputDir'), false);
  }
  assert.deepEqual(result, { ok: true, operation: 'calibration_secret_sync', secretSynced: true, scansPaused: true, workerHardOff: true });
});

for (const field of ['commit', 'runId', 'runAttempt']) test(`authorized ${field} mismatch cannot synchronize`, async t => {
  const s = await setup(t);
  s.options.loadContext = async () => ({ release: { ...s.release, [field]: 'different' } });
  await assert.rejects(runGitHubSecretSync(s.options), { code: 'calibration_github_authorized_release_mismatch' });
  assert.deepEqual(s.calls, []);
});

test('artifact tampering fails before any Cloudflare authorization read', async t => {
  const s = await setup(t); await writeFile(join(s.artifactDir, 'build/workers/default/bundle/index.js'), 'tampered');
  await assert.rejects(runGitHubSecretSync(s.options), { code: 'artifact_bytes_mismatch' }); assert.deepEqual(s.calls, []);
});

test('missing durable authorization fails before sync and ambiguous sync is never retried', async t => {
  const s = await setup(t);
  s.options.loadContext = async () => { throw new Error('private D1 authorization'); };
  await assert.rejects(runGitHubSecretSync(s.options)); assert.deepEqual(s.calls, []);
  s.options.loadContext = async () => ({ release: s.release }); let attempts = 0;
  s.options.sync = async () => { attempts++; throw new Error('private ambiguous Cloudflare response'); };
  await assert.rejects(runGitHubSecretSync(s.options)); assert.equal(attempts, 1);
  s.options.sync = async () => ({ ...response(), scansPaused: false });
  await assert.rejects(runGitHubSecretSync(s.options), { code: 'calibration_github_sync_unconfirmed' });
});

test('GitHub denial, redirected fetch, malformed JSON and transport errors fail closed', async () => {
  for (const fetcher of [async () => new Response('private', { status: 403 }),
    async () => new Response('private malformed'), async () => { throw new Error('private redirect or transport failure'); }]) {
    await assert.rejects(verifySourceRelease({ ...github(), fetcher }));
  }
});

test('CLI rejects options and prints no raw errors, paths, identities, artifacts or private context', async t => {
  const s = await setup(t), logs = [], errors = [], log = console.log, error = console.error;
  console.log = value => logs.push(value); console.error = value => errors.push(value);
  try {
    assert.equal(await main(['preflight'], s.env, s.options), true);
    assert.equal(await main(['sync'], s.env, s.options), true);
    s.options.sync = async () => { throw new Error('PRIVATE_SECRET /private/artifact private@example.com'); };
    assert.equal(await main(['sync'], s.env, s.options), false);
    assert.equal(await main(['sync', '--adapter', 'unsafe'], s.env, s.options), false);
    assert.equal(await main(['activate'], s.env, s.options), false);
  } finally { console.log = log; console.error = error; }
  assert.equal(logs.length, 2); assert.equal(errors.length, 3);
  for (const line of [...logs, ...errors]) {
    assert.doesNotMatch(line, /PRIVATE|private|artifact|@|12345|67890|synthetic-github|approval/);
    assert.equal(typeof JSON.parse(line).ok, 'boolean');
  }
  assert.equal(new Set(errors).size, 1);
});

test('workflow confines provider injection to final step after read-only authorization and downloads only sealed public bytes', async () => {
  const text = await readFile('.github/workflows/calibration-secret.yml', 'utf8');
  assert.match(text, /workflow_dispatch:/); assert.doesNotMatch(text, /\n  (push|pull_request|schedule):/);
  assert.match(text, /group: tallyman-cloudflare\n  cancel-in-progress: false/);
  assert.match(text, /environment: production/); assert.match(text, /persist-credentials: false/);
  assert.match(text, /github\.repository == 'niobium-nz\/tallyman'.*github\.ref == 'refs\/heads\/main'.*workflow_dispatch/);
  assert.match(text, /npm ci --ignore-scripts/); assert.doesNotMatch(text, /upload-artifact|contents: write|actions: write/);
  const steps = text.split(/\n      - /).slice(1);
  const protection = steps.findIndex(step => step.includes('node scripts/release/protection.mjs'));
  const source = steps.findIndex(step => step.includes('github-sync.mjs verify-source'));
  const download = steps.findIndex(step => step.startsWith('uses: actions/download-artifact@'));
  const preflight = steps.findIndex(step => step.includes('github-sync.mjs preflight'));
  const sync = steps.findIndex(step => step.includes('github-sync.mjs sync'));
  assert.ok(protection >= 0 && source > protection && download > source && preflight > download && sync > preflight);
  assert.ok(steps.slice(0, preflight).every(step => !step.includes('secrets.CLOUDFLARE')));
  assert.ok(steps.slice(0, sync).every(step => !step.includes('DATAFORSEO')));
  assert.equal((text.match(/secrets\.DATAFORSEO_APIKEY_BASE64/g) ?? []).length, 1);
  assert.match(steps[download], /name: tallyman-release-\$\{\{ github\.sha \}\}-\$\{\{ inputs\.release_run_attempt \}\}/);
  assert.match(steps[download], /repository: niobium-nz\/tallyman/);
  assert.match(steps[download], /run-id: \$\{\{ inputs\.release_run_id \}\}/);
  assert.match(steps[download], /path: \$\{\{ runner\.temp \}\}\/tallyman-calibration-release/);
  for (const action of text.matchAll(/uses: (actions\/[^@]+)@([^\s]+)/g)) assert.match(action[2], /^[a-f0-9]{40}$/);
});
