import type { FastifyBaseLogger } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Clock } from '../clock.js';
import type { CvvStore } from '../cvv/store.js';
import type { Store } from '../store/types.js';
import type { VaultProvider } from '../vault/provider.js';

const READY_CACHE_MS = 5_000;

export function healthRoutes(
  vault: VaultProvider,
  store: Store,
  cvv: CvvStore,
  clock: Clock,
): FastifyPluginAsyncZod {
  /** Asks every dependency. Which ones failed goes to the log, never to the caller. */
  async function check(log: FastifyBaseLogger): Promise<boolean> {
    const [vaultOk, storeOk, cvvOk] = await Promise.all([
      vault
        .health()
        .then((h) => h.ok)
        .catch(() => false),
      store.ping().catch(() => false),
      cvv.ping().catch(() => false),
    ]);
    const failed = [
      ...(vaultOk ? [] : ['vault']),
      ...(storeOk ? [] : ['store']),
      ...(cvvOk ? [] : ['cvv']),
    ];
    if (failed.length > 0) log.warn({ failed }, 'readiness_degraded');
    return failed.length === 0;
  }

  // One check serves every caller for 5 seconds, also the ones that arrive while it runs, so
  // the endpoint cannot be used to load the database, Redis and the key service.
  let last: { at: number; ready: Promise<boolean> } | undefined;
  function ready(log: FastifyBaseLogger): Promise<boolean> {
    const now = clock().getTime();
    if (!last || now - last.at >= READY_CACHE_MS) last = { at: now, ready: check(log) };
    return last.ready;
  }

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
    app.get(
      '/readyz',
      {
        // With the rate-limit store down this must answer 503, not fail in the limiter.
        config: { rateLimit: false },
        schema: {
          response: {
            200: z.object({ status: z.literal('ok') }),
            503: z.object({ status: z.literal('degraded') }),
          },
        },
      },
      async (_req, reply) => {
        if (await ready(app.log)) return reply.code(200).send({ status: 'ok' as const });
        return reply.code(503).send({ status: 'degraded' as const });
      },
    );

    return Promise.resolve();
  };
}
