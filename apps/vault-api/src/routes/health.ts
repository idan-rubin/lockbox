import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { VaultProvider } from '../vault/provider.js';

export function healthRoutes(vault: VaultProvider): FastifyPluginAsyncZod {
  return (app) => {
    app.get(
      '/healthz',
      { schema: { response: { 200: z.object({ status: z.string() }) } } },
      () => ({ status: 'ok' }),
    );

    app.get(
      '/readyz',
      { schema: { response: { 200: z.object({ status: z.string() }) } } },
      async () => {
        const { ok } = await vault.health();
        return { status: ok ? 'ok' : 'degraded' };
      },
    );

    return Promise.resolve();
  };
}
