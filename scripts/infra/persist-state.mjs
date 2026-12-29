// Persist only the validated, public resource manifest; never raw account inventory.
import { readFile } from 'node:fs/promises';
import { validateManifest } from './reconcile.mjs';

async function request(path, method = 'GET', body) {
  const response = await fetch(`https://api.github.com/repos/niobium-nz/tallyman/${path}`, {
    method, headers: { Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(20000),
  });
  if (response.status === 404 && method === 'GET') return null;
  if (!response.ok) throw new Error(`Manifest persistence failed: HTTP ${response.status}`);
  return response.json();
}
try {
  if (!process.env.GH_TOKEN || process.env.GITHUB_REF !== 'refs/heads/main') throw new Error('Trusted main context required');
  for (const environment of ['staging', 'production']) {
    const path = `infra/environments/${environment}.json`;
    let content;
    try { content = await readFile(path, 'utf8'); } catch (error) { if (error.code === 'ENOENT') continue; throw new Error('Manifest read failed'); }
    const manifest = validateManifest(JSON.parse(content), environment);
    content = `${JSON.stringify(manifest, null, 2)}\n`;
    const previous = await request(`contents/${path}?ref=main`);
    if (previous && Buffer.from(previous.content, 'base64').toString() === content) continue;
    await request(`contents/${path}`, 'PUT', { message: `chore: record ${environment} infrastructure ownership`, branch: 'main', content: Buffer.from(content).toString('base64'), ...(previous ? { sha: previous.sha } : {}) });
    console.log(`Persisted validated ${environment} ownership manifest.`);
  }
} catch (error) {
  console.error(error instanceof SyntaxError ? 'Invalid ownership manifest.' : error.message);
  process.exitCode = 1;
}
