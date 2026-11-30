import {
  paymentMethodsResponseSchema,
  submitCvvRequestSchema,
  submitCvvResponseSchema,
  tokenizeRequestSchema,
  tokenizeResponseSchema,
} from '@lockbox/types';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authenticateBrowser } from '../auth/context.js';
import type { RouteDeps } from './deps.js';

const idParams = z.object({ id: z.string().uuid() });
const okResponse = z.object({ status: z.literal('ok') });

/** Hosted-fields endpoints — authorized by a server-minted session token (or secret key). */
export function iframeRoutes(deps: RouteDeps): FastifyPluginAsyncZod {
  return (app) => {
    app.post(
      '/api/iframe/tokenize',
      {
        config: { rateLimitAuth: 'browser', rateLimit: { max: 20, timeWindow: '1 minute' } },
        schema: { body: tokenizeRequestSchema, response: { 200: tokenizeResponseSchema } },
      },
      async (req) => {
        const auth = await authenticateBrowser(
          req,
          deps.store,
          deps.sessions,
          deps.revocations,
          deps.clock(),
        );
        return deps.service.tokenizeCard(auth.tenantId, auth.userId, req.body);
      },
    );

    app.post(
      '/api/iframe/cvv',
      {
        config: { rateLimitAuth: 'browser', rateLimit: { max: 20, timeWindow: '1 minute' } },
        schema: { body: submitCvvRequestSchema, response: { 200: submitCvvResponseSchema } },
      },
      async (req) => {
        const auth = await authenticateBrowser(
          req,
          deps.store,
          deps.sessions,
          deps.revocations,
          deps.clock(),
        );
        return deps.service.submitCvv(auth.tenantId, auth.userId, req.body.cardId, req.body.cvv);
      },
    );

    app.get(
      '/api/iframe/cards',
      {
        config: { rateLimitAuth: 'browser' },
        schema: { response: { 200: paymentMethodsResponseSchema } },
      },
      async (req) => {
        const auth = await authenticateBrowser(
          req,
          deps.store,
          deps.sessions,
          deps.revocations,
          deps.clock(),
        );
        return deps.service.listPaymentMethods(auth.tenantId, auth.userId);
      },
    );

    app.delete(
      '/api/iframe/cards/:id',
      {
        config: { rateLimitAuth: 'browser' },
        schema: { params: idParams, response: { 200: okResponse } },
      },
      async (req) => {
        const auth = await authenticateBrowser(
          req,
          deps.store,
          deps.sessions,
          deps.revocations,
          deps.clock(),
        );
        await deps.service.deleteCard(auth.tenantId, auth.userId, req.params.id);
        return { status: 'ok' as const };
      },
    );

    app.post(
      '/api/iframe/cards/:id/default',
      {
        config: { rateLimitAuth: 'browser' },
        schema: { params: idParams, response: { 200: okResponse } },
      },
      async (req) => {
        const auth = await authenticateBrowser(
          req,
          deps.store,
          deps.sessions,
          deps.revocations,
          deps.clock(),
        );
        await deps.service.setDefaultCard(auth.tenantId, auth.userId, req.params.id);
        return { status: 'ok' as const };
      },
    );

    return Promise.resolve();
  };
}
