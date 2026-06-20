import {
  createMandateRequestSchema,
  createMandateResponseSchema,
  createSessionResponseSchema,
  paymentMethodsResponseSchema,
  requestRevealTokenRequestSchema,
  requestRevealTokenResponseSchema,
  revealCardDetailsResponseSchema,
} from '@lockbox/types';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { authenticate, authenticateBrowser, bearerToken, requireUserId } from '../auth/context.js';
import type { RouteDeps } from './deps.js';

/** The four byte-compatible v2 endpoints plus session minting. */
export function publicV2Routes(deps: RouteDeps): FastifyPluginAsyncZod {
  return (app) => {
    app.post(
      '/api/v2/mandate/create',
      {
        schema: {
          body: createMandateRequestSchema,
          response: { 200: createMandateResponseSchema },
        },
      },
      async (req) => {
        const auth = await authenticate(req, deps.store, 'secret');
        return deps.service.createMandate(auth.tenantId, auth.userId, req.body);
      },
    );

    // Server-only: the host backend mints a short-lived, user-bound token for its browser SDK.
    app.post(
      '/api/v2/session',
      { schema: { response: { 200: createSessionResponseSchema } } },
      async (req) => {
        const auth = await authenticate(req, deps.store, 'secret');
        const { token, expiresAt } = deps.sessions.mint(
          auth.tenantId,
          auth.userId,
          deps.sessionTtlSeconds,
          deps.clock(),
        );
        return { client_token: token, expires_at: expiresAt.toISOString() };
      },
    );

    app.post(
      '/api/v2/wallet/request_card_reveal_token',
      {
        schema: {
          body: requestRevealTokenRequestSchema,
          response: { 200: requestRevealTokenResponseSchema },
        },
      },
      async (req) => {
        const auth = await authenticate(req, deps.store, 'secret');
        return deps.service.requestRevealToken(auth.tenantId, auth.userId, req.body.mandate_id);
      },
    );

    app.get(
      '/api/v2/wallet/reveal_card_details',
      { schema: { response: { 200: revealCardDetailsResponseSchema } } },
      async (req) => {
        const userId = requireUserId(req);
        const token = bearerToken(req);
        return deps.service.revealCardDetails(userId, token);
      },
    );

    app.get(
      '/api/v2/wallet/payment-methods',
      { schema: { response: { 200: paymentMethodsResponseSchema } } },
      async (req) => {
        const auth = await authenticateBrowser(req, deps.store, deps.sessions, deps.clock());
        return deps.service.listPaymentMethods(auth.tenantId, auth.userId);
      },
    );

    return Promise.resolve();
  };
}
