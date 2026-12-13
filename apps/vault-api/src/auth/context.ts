import type { FastifyRequest } from 'fastify';
import { LockboxHeaders } from '@lockbox/types';
import { Errors } from '../errors.js';
import type { Store } from '../store/types.js';
import { hashSecret, safeEqualHex } from './keys.js';
import type { SessionRevocationStore } from './session-revocation.js';
import type { SessionSigner } from './session.js';

export type AuthContext = { tenantId: string; userId: string } & (
  { credential: 'api-key' } | { credential: 'session'; expiresAt: Date }
);

// The preHandler limiter and route share successful authentication for this request only.
const verifiedRequests = new WeakMap<FastifyRequest, AuthContext>();

// Every char must be printable and non-space (no control chars / whitespace / DEL).
function userIdHasOnlyPrintableChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c <= 0x20 || c === 0x7f) return false;
  }
  return true;
}

export function headerString(req: FastifyRequest, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

// Caller-supplied end-user id (tenant always comes from the key). Bounded + control-char-free
// so it can't bloat partition keys or forge log lines.
export function requireUserId(req: FastifyRequest): string {
  const userId = headerString(req, LockboxHeaders.UserId);
  if (!userId) {
    throw Errors.unauthorized(`Missing ${LockboxHeaders.UserId}`);
  }
  if (userId.length > 128 || !userIdHasOnlyPrintableChars(userId)) {
    throw Errors.unauthorized(`Invalid ${LockboxHeaders.UserId}`);
  }
  return userId;
}

async function secretKeyTenant(req: FastifyRequest, store: Store): Promise<string | null> {
  const presented = headerString(req, LockboxHeaders.ApiKey);
  if (!presented) return null;
  const presentedHash = hashSecret(presented);
  const record = await store.findApiKeyByHash(presentedHash);
  if (!record || record.kind !== 'secret' || !safeEqualHex(record.keyHash, presentedHash)) {
    throw Errors.unauthorized('Invalid API key');
  }
  return record.tenantId;
}

function authenticatedKey(req: FastifyRequest, tenantId: string, userId: string): AuthContext {
  const auth = { credential: 'api-key', tenantId, userId } as const;
  verifiedRequests.set(req, auth);
  return auth;
}

/** Server-to-server auth: the secret API key (x-api-key) + x-user-id. */
export async function authenticate(req: FastifyRequest, store: Store): Promise<AuthContext> {
  const cached = verifiedRequests.get(req);
  if (cached?.credential === 'api-key') return cached;
  const userId = requireUserId(req);
  const tenantId = await secretKeyTenant(req, store);
  if (tenantId === null) {
    throw Errors.unauthorized(`Missing ${LockboxHeaders.ApiKey}`);
  }
  return authenticatedKey(req, tenantId, userId);
}

/**
 * Browser/management auth: a server caller may use the secret key + x-user-id, or a browser
 * presents a server-minted session token. The public key is never trusted to assert a user.
 */
export async function authenticateBrowser(
  req: FastifyRequest,
  store: Store,
  sessions: SessionSigner,
  revocations: SessionRevocationStore,
  now: Date,
): Promise<AuthContext> {
  const cached = verifiedRequests.get(req);
  if (cached && (cached.credential === 'api-key' || cached.expiresAt > now)) return cached;
  const tenantId = await secretKeyTenant(req, store);
  if (tenantId !== null) {
    return authenticatedKey(req, tenantId, requireUserId(req));
  }
  const token = headerString(req, LockboxHeaders.Session);
  if (!token) {
    throw Errors.unauthorized('Missing session token');
  }
  const claims = sessions.verify(token, now);
  if (!claims) {
    throw Errors.unauthorized('Invalid or expired session');
  }
  const auth = {
    credential: 'session',
    tenantId: claims.tenantId,
    userId: claims.userId,
    expiresAt: claims.expiresAt,
  } as const;
  let revoked: boolean;
  try {
    revoked = await revocations.isRevoked(claims.jti, now);
  } catch (err) {
    req.log.error({ err }, 'session_revocation_check_failed');
    throw Errors.unavailable();
  }
  if (revoked) throw Errors.unauthorized('Session has been revoked');
  verifiedRequests.set(req, auth);
  return auth;
}

/** The bearer token as authentication reads it, or null when the request carries none. */
export function presentedBearerToken(req: FastifyRequest): string | null {
  const auth = headerString(req, 'authorization');
  if (!auth || !/^bearer /i.test(auth)) return null;
  return auth.slice('bearer '.length).trim();
}

export function bearerToken(req: FastifyRequest): string {
  const token = presentedBearerToken(req);
  if (token === null) throw Errors.unauthorized('Missing bearer token');
  return token;
}
