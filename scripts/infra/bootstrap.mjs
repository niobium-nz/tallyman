#!/usr/bin/env node
import { verifyProtection } from '../release/protection.mjs';
import { readFile, writeFile, rename, mkdir, open, unlink } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolve4, resolve6 } from 'node:dns/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { CloudflareAPI, InfraError, credentials, fail } from './cloudflare.mjs';
import { ENVIRONMENTS, emptyManifest, reconcile, validateManifest } from './reconcile.mjs';
import { requireInfrastructureEpochHold } from './epoch-admission.mjs';

export function argumentsFor(argv) {
  const modeFlags = argv.filter(a => ['--plan', '--apply'].includes(a));
  if (modeFlags.length !== 1) fail('invalid_arguments', 'Specify exactly one of --plan or --apply.');
  const result = { mode: modeFlags[0].slice(2), stateDirectory: 'infra/environments' };
  for (let i = 0; i < argv.length; i++) {
    if (modeFlags.includes(argv[i])) continue;
    if (!['--environment', '--state-dir'].includes(argv[i]) || !argv[i + 1] || argv[i + 1].startsWith('--')) fail('invalid_arguments', 'Supported options: --plan|--apply --environment staging|production [--state-dir PATH].');
    const key = argv[i] === '--environment' ? 'environment' : 'stateDirectory';
    if (key === 'environment' && result.environment) fail('invalid_arguments', 'Environment must be specified only once.');
    result[key] = argv[++i];
  }
  if (!ENVIRONMENTS[result.environment]) fail('invalid_arguments', 'Choose staging or production explicitly.');
  return result;
}

export async function loadManifest(path, environment) {
  try {
    const state = JSON.parse(await readFile(path, 'utf8'));
    return validateManifest(state, environment);
  } catch (error) {
    if (error.code === 'ENOENT') return emptyManifest(environment);
    if (error instanceof InfraError) throw error;
    fail('invalid_manifest', 'The environment manifest cannot be parsed or read.');
  }
}

export async function saveManifest(path, state) {
  validateManifest(state, state.environment);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  await rename(temporary, path);
}

export async function verifyReady(state, snapshot, { fetcher = fetch, resolver = async hostname => {
  const results = await Promise.allSettled([resolve4(hostname), resolve6(hostname)]);
  return results.flatMap(result => result.status === 'fulfilled' ? result.value : []);
}, wait = delay, attempts = 12, progress = () => {} } = {}) {
  if (!snapshot.domain?.cert_id) fail('certificate_pending', 'Workers Custom Domain has no managed certificate identifier yet. Rerun after issuance.');
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      if (!(await resolver(state.hostname)).length) throw new Error('pending DNS');
      for (const path of ['/', '/api/v1/health', '/assets/access-check.js']) {
        // Default fetch certificate validation establishes exact-host TLS readiness.
        const response = await fetcher(`https://${state.hostname}${path}`, { redirect: 'manual', signal: AbortSignal.timeout(10000), headers: { 'Cache-Control': 'no-cache' } });
        const location = response.headers.get('location');
        const redirect = location ? new URL(location, `https://${state.hostname}`) : null;
        if (![302, 303, 307].includes(response.status) || redirect?.origin !== state.access.issuer || !redirect.pathname.startsWith('/cdn-cgi/access/login')) throw new Error('Access interception pending');
      }
      return;
    } catch {
      if (attempt + 1 < attempts) { progress('Waiting for managed DNS, TLS and Access propagation.'); await wait(10000); }
    }
  }
  fail('readiness_pending', 'Managed DNS, TLS or full-host Access interception is not ready. Promotion remains blocked; rerun after propagation.');
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = argumentsFor(argv);
  // Validate all credentials before inventory, local state mutation or account mutation.
  const config = credentials(env, args.environment);
  const verifyMonitoring = config.monitoringClientId ? () => verifyProtection({ environment: 'production', token: env.GH_TOKEN,
    context: env, operation: 'production-infrastructure' }) : undefined;
  if (verifyMonitoring) await verifyMonitoring();
  const directory = resolve(args.stateDirectory);
  const path = resolve(directory, `${args.environment}.json`);
  const peerName = args.environment === 'staging' ? 'production' : 'staging';
  const state = await loadManifest(path, args.environment);
  const peer = await loadManifest(resolve(directory, `${peerName}.json`), peerName);
  requireInfrastructureEpochHold(state, config, args.mode);
  let lock;
  const lockPath = resolve(directory, '.bootstrap.lock');
  try {
    if (args.mode === 'apply') {
      await mkdir(directory, { recursive: true });
      try { lock = await open(lockPath, 'wx', 0o600); } catch { fail('locked', 'Another infrastructure apply may be running. Inspect the local state lock before retrying.'); }
    }
    const report = await reconcile({ api: new CloudflareAPI(config.token), config, state, peer, mode: args.mode, verifyMonitoring,
      save: manifest => saveManifest(path, manifest), ready: (manifest, snapshot) => verifyReady(manifest, snapshot, { progress: message => console.error(message) }) });
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (lock) { await lock.close(); await unlink(lockPath); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    // Never print raw exceptions or stacks from filesystem/network libraries.
    console.error(JSON.stringify(error instanceof InfraError ? { error: error.code, message: error.message } : { error: 'bootstrap_failed', message: 'Infrastructure bootstrap failed. Inspect protected runner state; raw diagnostics are withheld.' }));
    process.exitCode = 1;
  });
}
