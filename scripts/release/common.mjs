import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

export class ReleaseError extends Error {
  constructor(code) { super(code); this.name = 'ReleaseError'; this.code = code; }
}
export function check(value, code) { if (!value) throw new ReleaseError(code); }
export async function readJSON(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch { throw new ReleaseError('unreadable_release_input'); }
}
export async function writeJSON(path, value, mode = 0o600) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode });
}
export function isMain(meta) { return meta.url === pathToFileURL(process.argv[1] ?? '').href; }
export function reportError(error) {
  // Never print paths, provider responses, CLI output, account IDs, emails or stacks.
  const code = error instanceof ReleaseError ? error.code : 'release_operation_failed';
  console.error(`Release stopped: ${code}. Collection remains paused if the pause was reached; no automatic rollback or retry was attempted.`);
  process.exitCode = 1;
}
export function trustedContext(env = process.env) {
  check(env.GITHUB_ACTIONS === 'true' && env.GITHUB_REPOSITORY === 'niobium-nz/tallyman' &&
    env.GITHUB_REF === 'refs/heads/main' && ['push', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME), 'untrusted_release_context');
  check(/^[a-f0-9]{40}$/.test(env.GITHUB_SHA ?? '') && /^\d+$/.test(env.GITHUB_RUN_ID ?? '') &&
    /^\d+$/.test(env.GITHUB_RUN_ATTEMPT ?? ''), 'untrusted_release_identity');
  return { commit: env.GITHUB_SHA, runId: env.GITHUB_RUN_ID, runAttempt: env.GITHUB_RUN_ATTEMPT };
}
