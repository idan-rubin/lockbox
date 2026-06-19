import {
  createMandateRequestSchema,
  createMandateResponseSchema,
  paymentMethodsResponseSchema,
  requestRevealTokenRequestSchema,
  requestRevealTokenResponseSchema,
  revealCardDetailsResponseSchema,
} from '@lockbox/types';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { authenticate, bearerToken, requireUserId } from '../auth/context.js';
import type { RouteDeps } from './deps.js';

/** The four byte-compatible v2 endpoints (drop-in for existing server clients). */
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
        const auth = await authenticate(req, deps.store, 'public');
        return deps.service.listPaymentMethods(auth.tenantId, auth.userId);
      },
    );

    return Promise.resolve();
  };
}
