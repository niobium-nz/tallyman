// No Cloudflare access, D1, queue, customer data, or production credential.
import { pathToFileURL } from 'node:url';
import { probeSandbox } from '../src/provider/dataforseo.ts';
import type { SandboxProbeResult } from '../src/provider/dataforseo.ts';

const SECRET = 'DATAFORSEO_SANDBOX_APIKEY_BASE64';
export async function runSandbox(argv: string[], env: Record<string, string | undefined>,
  fetcher: typeof globalThis.fetch = globalThis.fetch): Promise<SandboxProbeResult> {
  const invalid = (): SandboxProbeResult => ({ mode: 'sandbox', sampleOnly: true, ok: false, error: 'invalid_environment' });
  if (argv.length !== 2 || argv[0] !== '--environment' || !['local', 'staging'].includes(argv[1]!)) return invalid();
  // No production tokens (even unused), alternate provider names, or
  // provider configuration overrides in this integration process.
  if (Object.keys(env).some(key => key.toUpperCase().startsWith('DATAFORSEO') && key !== SECRET)) return invalid();
  if (env.GITHUB_ACTIONS === 'true') {
    if (argv[1] !== 'staging' || env.GITHUB_REPOSITORY !== 'niobium-nz/tallyman' ||
        env.GITHUB_REF !== 'refs/heads/main' || env.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
        env.GITHUB_WORKFLOW_REF !== 'niobium-nz/tallyman/.github/workflows/provider-sandbox.yml@refs/heads/main' ||
        env.GITHUB_JOB !== 'probe' || !/^[a-f0-9]{40}$/.test(env.GITHUB_SHA ?? '')) return invalid();
  } else if (env.CI !== undefined || env.GITHUB_ACTIONS !== undefined) return invalid();
  return probeSandbox(argv[1]!, { apiKeyBase64: env[SECRET] ?? '' }, fetcher);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await runSandbox(process.argv.slice(2), process.env);
    console.log(JSON.stringify(result)); if (!result.ok) process.exitCode = 1;
  } catch {
    console.error(JSON.stringify({ mode: 'sandbox', sampleOnly: true, ok: false, error: 'transport_error' }));
    process.exitCode = 1;
  }
}
