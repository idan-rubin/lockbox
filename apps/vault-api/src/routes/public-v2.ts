import {
  createMandateRequestSchema,
  createMandateResponseSchema,
  createSessionResponseSchema,
  LockboxHeaders,
  paymentMethodsResponseSchema,
  requestRevealTokenRequestSchema,
  requestRevealTokenResponseSchema,
  revealCardDetailsResponseSchema,
} from '@lockbox/types';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  authenticate,
  authenticateBrowser,
  bearerToken,
  headerString,
  presentedBearerToken,
  requireUserId,
} from '../auth/context.js';
import { hashSecret } from '../auth/keys.js';
import type { RouteDeps } from './deps.js';

const revealRateLimit = {
  config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
} as const;

// Counted per presented token and client address, so attempts with one token cannot use up
// the budget of another.
function revealRateLimitKey(req: FastifyRequest): string {
  const presented = presentedBearerToken(req) ?? '';
  return `${hashSecret(presented).slice(0, 32)}:${req.ip}`;
}

const okResponse = z.object({ status: z.literal('ok') });

/** The four byte-compatible v2 endpoints plus session minting. */
export function publicV2Routes(deps: RouteDeps): FastifyPluginAsyncZod {
  return (app) => {
    app.post(
      '/api/v2/mandate/create',
      {
        config: { rateLimitAuth: 'server' },
        schema: {
          body: createMandateRequestSchema,
          response: { 200: createMandateResponseSchema },
        },
      },
      async (req) => {
        const auth = await authenticate(req, deps.store);
        return deps.service.createMandate(auth.tenantId, auth.userId, req.body);
      },
    );

    // Server-only: the host backend mints a short-lived, user-bound token for its browser SDK.
    app.post(
      '/api/v2/session',
      {
        config: { rateLimitAuth: 'server' },
        schema: { response: { 200: createSessionResponseSchema } },
      },
      async (req) => {
        const auth = await authenticate(req, deps.store);
        const { token, expiresAt } = deps.sessions.mint(
          auth.tenantId,
          auth.userId,
          deps.sessionTtlSeconds,
          deps.clock(),
        );
        return { client_token: token, expires_at: expiresAt.toISOString() };
      },
    );

    // Logout / revoke: deny-lists the presented session token's jti until it would expire.
    app.post(
      '/api/v2/session/revoke',
      { schema: { response: { 200: okResponse } } },
      async (req) => {
        const now = deps.clock();
        const claims = deps.sessions.verify(headerString(req, LockboxHeaders.Session) ?? '', now);
        if (claims) await deps.revocations.revoke(claims.jti, claims.expiresAt, now);
        return { status: 'ok' as const };
      },
    );

    app.post(
      '/api/v2/wallet/request_card_reveal_token',
      {
        config: { ...revealRateLimit.config, rateLimitAuth: 'server' },
        schema: {
          body: requestRevealTokenRequestSchema,
          response: { 200: requestRevealTokenResponseSchema },
        },
      },
      async (req) => {
        const auth = await authenticate(req, deps.store);
        return deps.service.requestRevealToken(auth.tenantId, auth.userId, req.body.mandate_id, {
          ip: req.ip,
          requestId: req.id,
        });
      },
    );

    // Authorized by the single-use bearer reveal token; x-user-id is a binding hint, not a
    // security boundary (the token itself is the credential — see SECURITY.md).
    app.get(
      '/api/v2/wallet/reveal_card_details',
      {
        config: {
          rateLimit: {
            ...revealRateLimit.config.rateLimit,
            hook: 'onRequest',
            keyGenerator: revealRateLimitKey,
          },
        },
        schema: { response: { 200: revealCardDetailsResponseSchema } },
      },
      async (req) => {
        const userId = requireUserId(req);
        const token = bearerToken(req);
        return deps.service.revealCardDetails(userId, token, { ip: req.ip, requestId: req.id });
      },
    );

    app.get(
      '/api/v2/wallet/payment-methods',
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

    return Promise.resolve();
  };
}
