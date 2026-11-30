import type { FastifyRequest } from 'fastify';
import { LockboxHeaders } from '@lockbox/types';
import { Errors } from '../errors.js';
import type { Store } from '../store/types.js';
import { hashSecret, safeEqualHex } from './keys.js';
import type { SessionRevocationStore } from './session-revocation.js';
import type { SessionSigner } from './session.js';

export interface AuthContext {
  tenantId: string;
  userId: string;
}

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

// The rate limiter and route authenticate the same request. Share the indexed lookup for
// this request only so a revoked key is always rechecked on the next request.
const verifiedTenants = new WeakMap<FastifyRequest, string | null>();

export async function verifiedSecretKeyTenant(
  req: FastifyRequest,
  store: Store,
  presented: string,
): Promise<string | null> {
  const cached = verifiedTenants.get(req);
  if (cached !== undefined) return cached;
  const presentedHash = hashSecret(presented);
  const record = await store.findApiKeyByHash(presentedHash);
  const tenant =
    record?.kind === 'secret' && safeEqualHex(record.keyHash, presentedHash)
      ? record.tenantId
      : null;
  verifiedTenants.set(req, tenant);
  return tenant;
}

async function secretKeyTenant(req: FastifyRequest, store: Store): Promise<string | null> {
  const presented = headerString(req, LockboxHeaders.ApiKey);
  if (!presented) return null;
  const tenant = await verifiedSecretKeyTenant(req, store, presented);
  if (tenant === null) throw Errors.unauthorized('Invalid API key');
  return tenant;
}

/** Server-to-server auth: the secret API key (x-api-key) + x-user-id. */
export async function authenticate(req: FastifyRequest, store: Store): Promise<AuthContext> {
  const userId = requireUserId(req);
  const tenantId = await secretKeyTenant(req, store);
  if (tenantId === null) {
    throw Errors.unauthorized(`Missing ${LockboxHeaders.ApiKey}`);
  }
  return { tenantId, userId };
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
  const apiKeyTenant = await secretKeyTenant(req, store);
  if (apiKeyTenant !== null) {
    return { tenantId: apiKeyTenant, userId: requireUserId(req) };
  }
  const token = headerString(req, LockboxHeaders.Session);
  if (!token) {
    throw Errors.unauthorized('Missing session token');
  }
  const claims = sessions.verify(token, now);
  if (!claims) {
    throw Errors.unauthorized('Invalid or expired session');
  }
  let revoked = false;
  try {
    revoked = await revocations.isRevoked(claims.jti, now);
  } catch (err) {
    req.log.warn({ err }, 'session_revocation_check_failed'); // fail open on store outage
  }
  if (revoked) {
    throw Errors.unauthorized('Session has been revoked');
  }
  return { tenantId: claims.tenantId, userId: claims.userId };
}

export function bearerToken(req: FastifyRequest): string {
  const auth = headerString(req, 'authorization');
  if (!auth || !/^bearer /i.test(auth)) {
    throw Errors.unauthorized('Missing bearer token');
  }
  return auth.slice('bearer '.length).trim();
}
