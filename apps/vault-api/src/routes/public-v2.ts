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
import { type AuditRecord, recordBestEffort, tokenHashPrefix } from '../audit/store.js';
import { hashSecret } from '../auth/keys.js';
import { Errors } from '../errors.js';
import { auditActor, requestContext, type RouteDeps } from './deps.js';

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

/** The audit record of a session token being minted or revoked. It names the token by hash only. */
function sessionRecord(
  event: 'session_minted' | 'session_revoked',
  session: { tenantId: string; userId: string; token: string },
  actor: string,
  req: FastifyRequest,
  at: Date,
): AuditRecord {
  return {
    tenantId: session.tenantId,
    userId: session.userId,
    actor,
    mandateId: null,
    cardId: null,
    event,
    outcome: 'success',
    tokenHashPrefix: tokenHashPrefix(hashSecret(session.token)),
    requesterIp: req.ip,
    requestId: req.id,
    at,
  };
}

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
        const auth = await authenticate(req, deps.store, deps.clock());
        return deps.service.createMandate(
          auth.tenantId,
          auth.userId,
          req.body,
          requestContext(req, auth),
        );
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
        const auth = await authenticate(req, deps.store, deps.clock());
        const now = deps.clock();
        const { tenantId, userId } = auth;
        const { token, expiresAt } = deps.sessions.mint(
          tenantId,
          userId,
          auth.keyId,
          deps.sessionTtlSeconds,
          now,
        );
        await recordBestEffort(
          deps.audit,
          sessionRecord('session_minted', { tenantId, userId, token }, auditActor(auth), req, now),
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
        const token = headerString(req, LockboxHeaders.Session) ?? '';
        const claims = deps.sessions.verifyForRevocation(token, now);
        if (claims === 'unverified') {
          throw Errors.unauthorized(
            'Could not verify the session for revocation',
            'invalid_session',
          );
        }
        if (claims) {
          await deps.revocations.revoke(claims.jti, claims.expiresAt, now);
          const { tenantId, userId } = claims;
          await recordBestEffort(
            deps.audit,
            sessionRecord(
              'session_revoked',
              { tenantId, userId, token },
              `session:${claims.jti}`,
              req,
              now,
            ),
          );
        }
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
        const auth = await authenticate(req, deps.store, deps.clock());
        return deps.service.requestRevealToken(
          auth.tenantId,
          auth.userId,
          auth.keyId,
          req.body.mandate_id,
          requestContext(req, auth),
        );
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
        return deps.service.revealCardDetails(userId, token, requestContext(req));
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
