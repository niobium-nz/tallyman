import { validateEnvironment, type Env, type JobMessage } from './env';
import { authenticate } from './auth';
import { readApi } from './api';
import { apiError, privateResponse } from './http';
import { runCron } from './scheduler';
import { consumeBatch } from './consumer';
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try { validateEnvironment(env); } catch { return apiError(503, 'configuration_unavailable'); }
    if (!await authenticate(request, env)) return apiError(401, 'authentication_required');
    const url = new URL(request.url);
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return readApi(request, env);
    if (!['GET', 'HEAD'].includes(request.method)) return apiError(405, 'method_not_allowed');
    try {
      const response = privateResponse(await env.ASSETS.fetch(request));
      // Vite's loopback development server injects inline HMR scripts.
      if (env.ENVIRONMENT === 'local') response.headers.delete('Content-Security-Policy');
      return response;
    } catch { return apiError(503, 'assets_unavailable'); }
  },
  async scheduled(event, env): Promise<void> {
    const workload = await runCron(event.cron, env);
    // Emit once after an observed result. Exceptions remain failures without a fabricated completion event.
    console.log(JSON.stringify(workload));
  },
  async queue(batch, env): Promise<void> {
    await consumeBatch(batch, env);
  },
} satisfies ExportedHandler<Env, JobMessage>;
