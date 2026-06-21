import type { FastifyRequest } from 'fastify';
import { LockboxHeaders } from '@lockbox/types';
import { Errors } from '../errors.js';
import type { Store } from '../store/types.js';
import { hashSecret } from './keys.js';
import type { SessionSigner } from './session.js';

export interface AuthContext {
  tenantId: string;
  userId: string;
}

function headerString(req: FastifyRequest, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** Server-to-server auth: the secret API key (x-api-key) + x-user-id. Tenant comes from the key. */
export async function authenticate(req: FastifyRequest, store: Store): Promise<AuthContext> {
  const userId = headerString(req, LockboxHeaders.UserId);
  if (!userId) {
    throw Errors.unauthorized(`Missing ${LockboxHeaders.UserId}`);
  }
  const presented = headerString(req, LockboxHeaders.ApiKey);
  if (!presented) {
    throw Errors.unauthorized(`Missing ${LockboxHeaders.ApiKey}`);
  }
  const record = await store.findApiKeyByHash(hashSecret(presented));
  if (!record || record.kind !== 'secret') {
    throw Errors.unauthorized('Invalid API key');
  }
  return { tenantId: record.tenantId, userId };
}

/**
 * Browser/management auth: a server caller may use the secret key + x-user-id, or a browser
 * presents a server-minted session token. The public key is never trusted to assert a user.
 */
export async function authenticateBrowser(
  req: FastifyRequest,
  store: Store,
  sessions: SessionSigner,
  now: Date,
): Promise<AuthContext> {
  const apiKey = headerString(req, LockboxHeaders.ApiKey);
  if (apiKey) {
    const userId = headerString(req, LockboxHeaders.UserId);
    if (!userId) {
      throw Errors.unauthorized(`Missing ${LockboxHeaders.UserId}`);
    }
    const record = await store.findApiKeyByHash(hashSecret(apiKey));
    if (!record || record.kind !== 'secret') {
      throw Errors.unauthorized('Invalid API key');
    }
    return { tenantId: record.tenantId, userId };
  }
  const token = headerString(req, LockboxHeaders.Session);
  if (token) {
    const claims = sessions.verify(token, now);
    if (!claims) {
      throw Errors.unauthorized('Invalid or expired session');
    }
    return { tenantId: claims.tenantId, userId: claims.userId };
  }
  throw Errors.unauthorized('Missing session token');
}

export function requireUserId(req: FastifyRequest): string {
  const userId = headerString(req, LockboxHeaders.UserId);
  if (!userId) {
    throw Errors.unauthorized(`Missing ${LockboxHeaders.UserId}`);
  }
  return userId;
}

export function bearerToken(req: FastifyRequest): string {
  const auth = headerString(req, 'authorization');
  if (!auth || !/^bearer /i.test(auth)) {
    throw Errors.unauthorized('Missing bearer token');
  }
  return auth.slice('bearer '.length).trim();
}
