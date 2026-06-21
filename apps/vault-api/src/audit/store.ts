import type { FastifyBaseLogger } from 'fastify';

// Append-only reveal audit trail (PCI-DSS Req 10). Records never carry PAN/CVV or the raw
// token — only a short token-hash prefix. Retention/WORM/SIEM are operational (see SECURITY.md).
export type RevealAuditEvent = 'reveal_token_minted' | 'reveal_succeeded' | 'reveal_failed';

export interface RevealAuditRecord {
  tenantId: string;
  userId: string;
  mandateId: string | null;
  cardId: string | null;
  event: RevealAuditEvent;
  outcome: 'success' | 'failure';
  reason?: string | null;
  tokenHashPrefix?: string | null;
  requesterIp?: string | null;
  requestId?: string | null;
  at: Date;
}

export interface AuditStore {
  recordReveal(record: RevealAuditRecord): Promise<void>;
}

export function tokenHashPrefix(tokenHash: string): string {
  return tokenHash.slice(0, 8);
}

export class InMemoryAuditStore implements AuditStore {
  readonly events: RevealAuditRecord[] = [];

  recordReveal(record: RevealAuditRecord): Promise<void> {
    this.events.push({ ...record });
    return Promise.resolve();
  }
}

// Emits a structured (cardholder-data-free) audit log line for SIEM, then persists.
export class LoggingAuditStore implements AuditStore {
  constructor(
    private readonly inner: AuditStore,
    private readonly logger: FastifyBaseLogger,
  ) {}

  async recordReveal(record: RevealAuditRecord): Promise<void> {
    this.logger.info(
      {
        audit: true,
        event: record.event,
        outcome: record.outcome,
        tenantId: record.tenantId,
        userId: record.userId,
        mandateId: record.mandateId,
        cardId: record.cardId,
        reason: record.reason ?? undefined,
        tokenHashPrefix: record.tokenHashPrefix ?? undefined,
        requesterIp: record.requesterIp ?? undefined,
        requestId: record.requestId ?? undefined,
      },
      'reveal_audit',
    );
    await this.inner.recordReveal(record);
  }
}
