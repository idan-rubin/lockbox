import { and, asc, eq, gte, inArray, lt } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { revealEvents } from '../db/schema.js';
import type { AuditEvent, AuditRecord, AuditStore } from './store.js';

/** Postgres-backed audit store (the reveal_events table). Rows are inserted, never changed. */
export class PostgresAuditStore implements AuditStore {
  constructor(private readonly db: Database) {}

  async record(record: AuditRecord, deliveryId?: string): Promise<void> {
    const insert = this.db.insert(revealEvents).values({
      id: deliveryId,
      tenantId: record.tenantId,
      userId: record.userId,
      presentedUserId: record.presentedUserId ?? null,
      actor: record.actor ?? null,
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
    if (deliveryId) await insert.onConflictDoNothing({ target: revealEvents.id });
    else await insert;
  }

  // Served by the (tenant_id, created_at) index.
  async countSince(tenantId: string, event: AuditEvent, since: Date): Promise<number> {
    return this.db.$count(
      revealEvents,
      and(
        eq(revealEvents.tenantId, tenantId),
        eq(revealEvents.event, event),
        gte(revealEvents.createdAt, since),
      ),
    );
  }

  async purgeBefore(cutoff: Date, limit: number): Promise<number> {
    const doomed = this.db
      .select({ id: revealEvents.id })
      .from(revealEvents)
      .where(lt(revealEvents.createdAt, cutoff))
      .orderBy(asc(revealEvents.createdAt))
      .limit(limit);
    const deleted = await this.db
      .delete(revealEvents)
      .where(inArray(revealEvents.id, doomed))
      .returning({ id: revealEvents.id });
    return deleted.length;
  }
}
