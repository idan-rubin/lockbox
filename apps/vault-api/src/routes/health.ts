import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { CvvStore } from '../cvv/store.js';
import type { Store } from '../store/types.js';
import type { VaultProvider } from '../vault/provider.js';

export function healthRoutes(
  vault: VaultProvider,
  store: Store,
  cvv: CvvStore,
): FastifyPluginAsyncZod {
  return (app) => {
    app.get(
      '/healthz',
      {
        // Liveness must not depend on the rate-limit store.
        config: { rateLimit: false },
        schema: { response: { 200: z.object({ status: z.string() }) } },
      },
      () => ({ status: 'ok' }),
    );

    // Readiness reflects real dependency health and returns 503 when degraded so k8s
    // (which only inspects the status code) takes the pod out of rotation.
    app.get('/readyz', async (_req, reply) => {
      const [vaultOk, storeOk, cvvOk] = await Promise.all([
        vault
          .health()
          .then((h) => h.ok)
          .catch(() => false),
        store.ping().catch(() => false),
        cvv.ping().catch(() => false),
      ]);
      const ok = vaultOk && storeOk && cvvOk;
      return reply
        .code(ok ? 200 : 503)
        .send({ status: ok ? 'ok' : 'degraded', vault: vaultOk, store: storeOk, cvv: cvvOk });
    });

    return Promise.resolve();
  };
}
