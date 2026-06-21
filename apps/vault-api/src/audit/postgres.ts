import type { Database } from '../db/client.js';
import { revealEvents } from '../db/schema.js';
import type { AuditStore, RevealAuditRecord } from './store.js';

/** Postgres-backed, insert-only audit store (writes to the reveal_events table). */
export class PostgresAuditStore implements AuditStore {
  constructor(private readonly db: Database) {}

  async recordReveal(record: RevealAuditRecord): Promise<void> {
    await this.db.insert(revealEvents).values({
      tenantId: record.tenantId,
      userId: record.userId,
      mandateId: record.mandateId,
      cardId: record.cardId,
      event: record.event,
      outcome: record.outcome,
      reason: record.reason ?? null,
      tokenHashPrefix: record.tokenHashPrefix ?? null,
      requesterIp: record.requesterIp ?? null,
      requestId: record.requestId ?? null,
      createdAt: record.at,
    });
  }
}
