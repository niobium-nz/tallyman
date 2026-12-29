import { isLocalIdentity, validateEnvironment, type Env, type JobMessage } from './env';
function error(status: number, code: string): Response {
  return Response.json({ error: { code, message: code, requestId: crypto.randomUUID() } }, { status, headers: { 'Cache-Control': 'private, no-store' } });
}
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try { validateEnvironment(env); } catch { return error(503, 'configuration_unavailable'); }
    if (!isLocalIdentity(request, env)) return error(401, 'authentication_required');
    const url = new URL(request.url);
    if (url.pathname === '/api/v1/status') {
      return Response.json({ service: 'paused', applicationVersion: env.APPLICATION_VERSION, schemaVersion: '0', scansEnabled: false, lastDispatcherAt: null, staleBusinesses: 0, unknownJobs: 0, unfinishedScans: 0, checkedAt: new Date().toISOString() }, { headers: { 'Cache-Control': 'private, no-store' } });
    }
    if (url.pathname.startsWith('/api/')) return error(404, 'not_found');
    const asset = await env.ASSETS.fetch(request);
    const response = new Response(asset.body, asset);
    response.headers.set('Cache-Control', 'private, no-store');
    return response;
  },
  async scheduled(_event, env): Promise<void> { validateEnvironment(env); },
  async queue(batch, env): Promise<void> {
    validateEnvironment(env);
    for (const message of batch.messages) message.retry({ delaySeconds: 300 });
  },
} satisfies ExportedHandler<Env, JobMessage>;
