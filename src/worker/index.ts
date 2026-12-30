import { validateEnvironment, type Env, type JobMessage } from './env';
import { authenticate } from './auth';
import { readApi } from './api';
import { apiError, privateResponse } from './http';
import { runCron } from './scheduler';
import { consumeBatch } from './consumer';
import { categorize, FetchObservation, markHandledEvent, observesFetch } from './fetch-workload';
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try { validateEnvironment(env); } catch { return apiError(503, 'configuration_unavailable'); }
    const first = markHandledEvent(env);
    const observation = observesFetch(env) ? new FetchObservation(first) : undefined;
    if (!await authenticate(request, env, undefined, observation)) return apiError(401, 'authentication_required');
    const url = new URL(request.url);
    if (observation) observation.route = categorize(url.pathname);
    const finish = (response: Response): Response => observation?.finish(response) ?? response;
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return finish(await readApi(request, env, undefined, observation));
    if (!['GET', 'HEAD'].includes(request.method)) return finish(apiError(405, 'method_not_allowed'));
    try {
      const asset = await env.ASSETS.fetch(request);
      if (observation) {
        observation.assetBindingCompleted = true;
        const cache = asset.headers.get('CF-Cache-Status');
        observation.assetCache = cache === null ? 'unknown' : cache === 'HIT' ? 'hit' : cache === 'MISS' ? 'miss' : 'other';
      }
      const response = privateResponse(asset);
      // Vite's loopback development server injects inline HMR scripts.
      if (env.ENVIRONMENT === 'local') response.headers.delete('Content-Security-Policy');
      return finish(response);
    } catch { return finish(apiError(503, 'assets_unavailable')); }
  },
  async scheduled(event, env): Promise<void> {
    markHandledEvent(env);
    const workload = await runCron(event.cron, env);
    // Emit once after an observed result. Exceptions remain failures without a fabricated completion event.
    console.log(JSON.stringify(workload));
  },
  async queue(batch, env): Promise<void> {
    markHandledEvent(env);
    await consumeBatch(batch, env);
  },
} satisfies ExportedHandler<Env, JobMessage>;
