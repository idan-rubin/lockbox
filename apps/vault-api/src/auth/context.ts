import type { FastifyRequest } from 'fastify';
import { LockboxHeaders } from '@lockbox/types';
import { type AppError, Errors } from '../errors.js';
import type { ApiKeyRecord, Store } from '../store/types.js';
import { addressInRanges } from './address-ranges.js';
import { hashSecret, safeEqualHex } from './keys.js';
import type { SessionRevocationStore } from './session-revocation.js';
import type { SessionSigner } from './session.js';

/**
 * Who a request acts for. `keyId` is the secret key presented, or the key that minted the
 * session.
 */
export type AuthContext = { tenantId: string; userId: string; keyId: string } & (
  { credential: 'api-key' } | { credential: 'session'; sessionId: string; expiresAt: Date }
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
    throw Errors.unauthorized(`Missing ${LockboxHeaders.UserId}`, 'missing_credentials');
  }
  if (userId.length > 128 || !userIdHasOnlyPrintableChars(userId)) {
    throw Errors.unauthorized(`Invalid ${LockboxHeaders.UserId}`, 'invalid_user_id');
  }
  return userId;
}

// The four ways a presented secret key can be turned away read the same to the caller.
function invalidApiKey(reason: string): AppError {
  return Errors.unauthorized('Invalid API key', reason);
}

/** Why a stored key is not in use at `now`, or null when it is. */
function keyRefusal(key: ApiKeyRecord, now: Date): 'revoked_api_key' | 'expired_api_key' | null {
  if (key.revokedAt !== null) return 'revoked_api_key';
  if (key.expiresAt !== null && key.expiresAt <= now) return 'expired_api_key';
  return null;
}

// A tenant without a row has no status and is refused like a suspended one.
function requireActiveTenant(key: ApiKeyRecord): void {
  if (key.tenantStatus !== 'active') {
    throw Errors.forbidden('Tenant is not active', 'tenant_not_active');
  }
}

// Only the public identifiers leave credential validation. Neither a stored key hash
// nor the credential itself belongs in the request cache or a signed browser session.
type KeyIdentity = Pick<AuthContext, 'tenantId' | 'keyId'>;

async function presentedSecretKey(
  req: FastifyRequest,
  store: Store,
  now: Date,
): Promise<KeyIdentity | null> {
  const presented = headerString(req, LockboxHeaders.ApiKey);
  if (!presented) return null;
  const presentedHash = hashSecret(presented);
  const record = await store.findApiKeyByHash(presentedHash);
  if (!record || record.kind !== 'secret' || !safeEqualHex(record.keyHash, presentedHash)) {
    throw invalidApiKey('invalid_api_key');
  }
  const refusal = keyRefusal(record, now);
  if (refusal) throw invalidApiKey(refusal);
  if (record.allowedCidrs !== null && !addressInRanges(req.ip, record.allowedCidrs)) {
    throw invalidApiKey('source_not_allowed');
  }
  requireActiveTenant(record);
  return { tenantId: record.tenantId, keyId: record.id };
}

function authenticatedKey(
  req: FastifyRequest,
  { tenantId, keyId }: KeyIdentity,
  userId: string,
): AuthContext {
  const auth = { credential: 'api-key', tenantId, userId, keyId } as const;
  verifiedRequests.set(req, auth);
  return auth;
}

/** Server-to-server auth: the secret API key (x-api-key) + x-user-id. */
export async function authenticate(
  req: FastifyRequest,
  store: Store,
  now: Date,
): Promise<AuthContext> {
  const cached = verifiedRequests.get(req);
  if (cached?.credential === 'api-key') return cached;
  const userId = requireUserId(req);
  const key = await presentedSecretKey(req, store, now);
  if (key === null) {
    throw Errors.unauthorized(`Missing ${LockboxHeaders.ApiKey}`, 'missing_credentials');
  }
  return authenticatedKey(req, key, userId);
}

/**
 * A session stands on the key that minted it: it stops when that key is revoked or expires, or
 * when the tenant stops being active. The key's address ranges describe the tenant's servers
 * and do not apply to the browser that holds the session.
 */
async function presentedSession(
  req: FastifyRequest,
  store: Store,
  sessions: SessionSigner,
  revocations: SessionRevocationStore,
  now: Date,
): Promise<AuthContext> {
  const token = headerString(req, LockboxHeaders.Session);
  if (!token) {
    throw Errors.unauthorized('Missing session token', 'missing_credentials');
  }
  const claims = sessions.verify(token, now);
  if (!claims) {
    throw Errors.unauthorized('Invalid or expired session', 'invalid_session');
  }
  let revoked: boolean;
  try {
    revoked = await revocations.isRevoked(claims.jti, now);
  } catch (err) {
    req.log.error({ err }, 'session_revocation_check_failed');
    throw Errors.unavailable();
  }
  if (revoked) throw Errors.unauthorized('Session has been revoked', 'session_revoked');
  const key = await store.findApiKeyById(claims.keyId);
  if (
    !key ||
    key.kind !== 'secret' ||
    key.id !== claims.keyId ||
    key.tenantId !== claims.tenantId ||
    keyRefusal(key, now) !== null
  ) {
    throw Errors.unauthorized('Invalid or expired session', 'session_key_inactive');
  }
  requireActiveTenant(key);
  const auth = {
    credential: 'session',
    tenantId: claims.tenantId,
    userId: claims.userId,
    keyId: claims.keyId,
    sessionId: claims.jti,
    expiresAt: claims.expiresAt,
  } as const;
  verifiedRequests.set(req, auth);
  return auth;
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
  const key = await presentedSecretKey(req, store, now);
  if (key !== null) {
    return authenticatedKey(req, key, requireUserId(req));
  }
  return presentedSession(req, store, sessions, revocations, now);
}

/** Browser-only auth: a session token and nothing else. An API key on the request is refused. */
export async function authenticateSession(
  req: FastifyRequest,
  store: Store,
  sessions: SessionSigner,
  revocations: SessionRevocationStore,
  now: Date,
): Promise<AuthContext> {
  if (headerString(req, LockboxHeaders.ApiKey) !== undefined) {
    throw Errors.unauthorized('A browser session is required', 'session_required');
  }
  const cached = verifiedRequests.get(req);
  if (cached?.credential === 'session' && cached.expiresAt > now) return cached;
  return presentedSession(req, store, sessions, revocations, now);
}

/** The bearer token as authentication reads it, or null when the request carries none. */
export function presentedBearerToken(req: FastifyRequest): string | null {
  const auth = headerString(req, 'authorization');
  if (!auth || !/^bearer /i.test(auth)) return null;
  return auth.slice('bearer '.length).trim();
}

export function bearerToken(req: FastifyRequest): string {
  const token = presentedBearerToken(req);
  if (token === null) throw Errors.unauthorized('Missing bearer token', 'missing_credentials');
  return token;
}
