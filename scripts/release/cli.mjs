import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { check, ReleaseError } from './common.mjs';

export function runCf(args, { cwd = process.cwd(), env = process.env, spawnProcess = spawn } = {}) {
  // Only deployment credentials and ordinary process settings reach cf. No provider,
  // GitHub, Access service-token or identity allowlist secret is inherited.
  const childEnv = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'SystemRoot'].filter(key => env[key]).map(key => [key, env[key]]));
  Object.assign(childEnv, { CI: 'true', NO_COLOR: '1', CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN,
    CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_SEND_METRICS: 'false' });
  check(args.every(arg => typeof arg === 'string'), 'invalid_cli_arguments');
  return new Promise((resolvePromise, reject) => {
    const child = spawnProcess(resolve(cwd, 'node_modules/.bin/cf'), args, { cwd, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    let size = 0, settled = false;
    const finish = error => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolvePromise(); };
    const timer = setTimeout(() => { child.kill('SIGTERM'); finish(new ReleaseError('cloudflare_cli_timeout')); }, 300000);
    const discard = chunk => {
      size += chunk.length;
      if (size > 4 * 1024 ** 2) { child.kill('SIGTERM'); finish(new ReleaseError('cloudflare_cli_output_limit')); }
    };
    child.stdout.on('data', discard); child.stderr.on('data', discard);
    child.on('error', () => finish(new ReleaseError('cloudflare_cli_failed')));
    child.on('close', code => finish(code === 0 ? undefined : new ReleaseError('cloudflare_cli_failed')));
  });
}
