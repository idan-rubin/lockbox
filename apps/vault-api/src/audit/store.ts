import type { FastifyBaseLogger } from 'fastify';
import { databaseErrorCode, errorType } from '../errors.js';

// Audit trail (PCI-DSS Req 10). Records never carry PAN/CVV or a raw token — only a short
// token-hash prefix. Rows are only ever added, and removed by the retention purge once they
// are older than the audit retention period. WORM/SIEM are operational (see SECURITY.md).
export type AuditEvent =
  | 'reveal_token_minted'
  | 'reveal_succeeded'
  | 'reveal_failed'
  | 'reveal_cap_reached'
  | 'auth_failed'
  | 'card_saved'
  | 'card_deleted'
  | 'card_default_set'
  | 'cvv_submitted'
  | 'mandate_created'
  | 'session_minted'
  | 'session_revoked'
  | 'data_purged'
  | 'api_key_issued'
  | 'api_key_rotated'
  | 'api_key_revoked'
  | 'tenant_status_changed';

export interface AuditRecord {
  /** Null when the request could not be tied to a tenant. */
  tenantId: string | null;
  /** The user the credential or token is bound to; null when that is not known. */
  userId: string | null;
  /** The user id the caller presented, where that can differ from the bound user. */
  presentedUserId?: string | null;
  /** Who acted: 'key:<api key id>', 'session:<session id>', 'admin-cli' or 'system'. */
  actor?: string | null;
  mandateId: string | null;
  cardId: string | null;
  event: AuditEvent;
  outcome: 'success' | 'failure';
  /** A stable code, never free text. */
  reason?: string | null;
  tokenHashPrefix?: string | null;
  requesterIp?: string | null;
  requestId?: string | null;
  at: Date;
}

export interface AuditStore {
  /** A retry with the same delivery id must not insert a second row. */
  record(record: AuditRecord, deliveryId?: string): Promise<void>;
  /** How many rows of `event` the tenant has at or after `since`. */
  countSince(tenantId: string, event: AuditEvent, since: Date): Promise<number>;
  /** Retention only: deletes at most `limit` rows older than `cutoff`, the oldest first. */
  purgeBefore(cutoff: Date, limit: number): Promise<number>;
}

export function tokenHashPrefix(tokenHash: string): string {
  return tokenHash.slice(0, 8);
}

/** Writes a record whose loss must not fail the request. LoggingAuditStore logs and counts it. */
export function recordBestEffort(audit: AuditStore, record: AuditRecord): Promise<void> {
  return audit.record(record).catch(() => undefined);
}

export class InMemoryAuditStore implements AuditStore {
  readonly events: AuditRecord[] = [];
  private readonly delivered = new Set<string>();

  record(record: AuditRecord, deliveryId?: string): Promise<void> {
    if (deliveryId) {
      if (this.delivered.has(deliveryId)) return Promise.resolve();
      this.delivered.add(deliveryId);
    }
    this.events.push({ ...record });
    return Promise.resolve();
  }

  countSince(tenantId: string, event: AuditEvent, since: Date): Promise<number> {
    const count = this.events.filter(
      (e) => e.tenantId === tenantId && e.event === event && e.at.getTime() >= since.getTime(),
    ).length;
    return Promise.resolve(count);
  }

  purgeBefore(cutoff: Date, limit: number): Promise<number> {
    const doomed = new Set(
      this.events
        .filter((e) => e.at.getTime() < cutoff.getTime())
        .sort((a, b) => a.at.getTime() - b.at.getTime())
        .slice(0, limit),
    );
    const kept = this.events.filter((e) => !doomed.has(e));
    this.events.splice(0, this.events.length, ...kept);
    return Promise.resolve(doomed.size);
  }
}

// Emits a structured (cardholder-data-free) audit log line for SIEM, then persists.
export class LoggingAuditStore implements AuditStore {
  /** Writes the wrapped store refused since the process started. */
  failures = 0;

  constructor(
    private readonly inner: AuditStore,
    private readonly logger: FastifyBaseLogger,
  ) {}

  async record(record: AuditRecord, deliveryId?: string): Promise<void> {
    this.logger.info(
      {
        audit: true,
        event: record.event,
        outcome: record.outcome,
        tenantId: record.tenantId,
        userId: record.userId,
        presentedUserId: record.presentedUserId ?? undefined,
        actor: record.actor ?? undefined,
        mandateId: record.mandateId,
        cardId: record.cardId,
        reason: record.reason ?? undefined,
        tokenHashPrefix: record.tokenHashPrefix ?? undefined,
        requesterIp: record.requesterIp ?? undefined,
        requestId: record.requestId ?? undefined,
      },
      'audit_event',
    );
    try {
      await this.inner.record(record, deliveryId);
    } catch (err) {
      this.failures += 1;
      // A query error's message holds the statement and its values, so only its kind is logged.
      this.logger.error(
        {
          event: record.event,
          failures: this.failures,
          errorType: errorType(err),
          code: databaseErrorCode(err),
        },
        'audit_write_failed',
      );
      throw err;
    }
  }

  countSince(tenantId: string, event: AuditEvent, since: Date): Promise<number> {
    return this.inner.countSince(tenantId, event, since);
  }

  purgeBefore(cutoff: Date, limit: number): Promise<number> {
    return this.inner.purgeBefore(cutoff, limit);
  }
}
