import type { Store } from '../store/types.js';
import type { AuditEvent, AuditStore } from './store.js';

export function recordAdminEvent(
  audit: AuditStore,
  event: AuditEvent,
  tenantId: string,
  reason: string,
  at: Date,
  deliveryId?: string,
): Promise<void> {
  return audit.record(
    {
      tenantId,
      userId: null,
      actor: 'admin-cli',
      mandateId: null,
      cardId: null,
      event,
      outcome: 'success',
      reason,
      at,
    },
    deliveryId,
  );
}

// The CLI retries changes for one tenant. Scheduled maintenance recovers events even if
// the CLI exited before reporting the error. An interrupted delivery reuses its audit id.
export async function flushAdminAudits(
  { store, audit }: { store: Store; audit: AuditStore },
  tenantId?: string,
): Promise<boolean> {
  const batchSize = 100;
  try {
    for (;;) {
      const pending = await store.pendingAdminAudits(tenantId, batchSize);
      for (const row of pending) {
        await recordAdminEvent(audit, row.event, row.tenantId, row.reason, row.createdAt, row.id);
        await store.acknowledgeAdminAudit(row.id);
      }
      if (pending.length < batchSize) return true;
    }
  } catch {
    return false;
  }
}
