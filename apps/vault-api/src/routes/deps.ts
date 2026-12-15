import type { FastifyRequest } from 'fastify';
import type { AuditStore } from '../audit/store.js';
import type { AuthContext } from '../auth/context.js';
import type { SessionRevocationStore } from '../auth/session-revocation.js';
import type { SessionSigner } from '../auth/session.js';
import type { Clock } from '../clock.js';
import type { RequestContext, VaultService } from '../service.js';
import type { Store } from '../store/types.js';

export interface RouteDeps {
  service: VaultService;
  store: Store;
  sessions: SessionSigner;
  revocations: SessionRevocationStore;
  audit: AuditStore;
  clock: Clock;
  sessionTtlSeconds: number;
  tenantTokenizationAttemptsPerMinute: number;
}

/** How the audit trail names the credential that acted: the API key or the session, by id. */
export function auditActor(auth: AuthContext): string {
  return auth.credential === 'api-key' ? `key:${auth.keyId}` : `session:${auth.sessionId}`;
}

/** What the audit trail keeps about a request: where it came from and which credential acted. */
export function requestContext(req: FastifyRequest, auth?: AuthContext): RequestContext {
  return { ip: req.ip, requestId: req.id, actor: auth ? auditActor(auth) : null };
}
