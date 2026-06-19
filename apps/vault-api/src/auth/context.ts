import type { FastifyRequest } from 'fastify';
import { LockboxHeaders } from '@lockbox/types';
import { Errors } from '../errors.js';
import type { ApiKeyKind, Store } from '../store/types.js';
import { hashSecret } from './keys.js';

export interface AuthContext {
  tenantId: string;
  userId: string;
}

function headerString(req: FastifyRequest, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** Resolve tenant + user from an API key of the required scope. Tenant comes from the key. */
export async function authenticate(
  req: FastifyRequest,
  store: Store,
  requiredKind: ApiKeyKind,
): Promise<AuthContext> {
  const userId = headerString(req, LockboxHeaders.UserId);
  if (!userId) {
    throw Errors.unauthorized(`Missing ${LockboxHeaders.UserId}`);
  }
  const keyHeader = requiredKind === 'secret' ? LockboxHeaders.ApiKey : LockboxHeaders.PublicKey;
  const presented = headerString(req, keyHeader);
  if (!presented) {
    throw Errors.unauthorized(`Missing ${keyHeader}`);
  }
  const record = await store.findApiKeyByHash(hashSecret(presented));
  if (!record || record.kind !== requiredKind) {
    throw Errors.unauthorized('Invalid API key');
  }
  return { tenantId: record.tenantId, userId };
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
