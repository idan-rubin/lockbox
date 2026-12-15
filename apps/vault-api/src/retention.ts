import type { FastifyBaseLogger } from 'fastify';
import { type AuditStore, recordBestEffort } from './audit/store.js';
import { describeError } from './logging.js';
import { retryMetadataDeletes } from './metadata-cleanup.js';
import type { VaultProvider } from './vault/provider.js';
import type { Store } from './store/types.js';

const DAY_MS = 86_400_000;
const FIRST_RUN_DELAY_MS = 60_000;
// Each statement deletes a bounded number of rows, so none runs into the statement deadline.
const BATCH_SIZE = 1000;

export interface RetentionDeps {
  store: Store;
  vault?: VaultProvider;
  audit: AuditStore;
  logger?: FastifyBaseLogger;
  /** Rows deleted by one statement. */
  batchSize?: number;
}

export interface RetentionPeriods {
  /** Reveal tokens, mandates and deleted cards are kept this long. */
  retentionDays: number;
  /** Audit rows are kept this long. */
  auditRetentionDays: number;
}

export interface PurgeCounts {
  tokens: number;
  mandates: number;
  cards: number;
  audit: number;
}

/**
 * Deletes rows that are past their retention period: reveal tokens by expiry, mandates by
 * creation, deleted cards by their last update, audit rows by age. Tokens go before the
 * mandates they name, and both before the cards they name. Active cards are never touched.
 * Every run leaves one `data_purged` audit row with its counts, also a run that failed.
 */
export async function purgeExpired(
  deps: RetentionDeps,
  now: Date,
  periods: RetentionPeriods,
): Promise<PurgeCounts> {
  const { store, audit, logger, batchSize = BATCH_SIZE } = deps;
  const cutoff = new Date(now.getTime() - periods.retentionDays * DAY_MS);
  const auditCutoff = new Date(now.getTime() - periods.auditRetentionDays * DAY_MS);
  const counts: PurgeCounts = { tokens: 0, mandates: 0, cards: 0, audit: 0 };

  const drain = async (kind: keyof PurgeCounts, purge: (limit: number) => Promise<number>) => {
    for (;;) {
      const deleted = await purge(batchSize);
      counts[kind] += deleted;
      if (deleted < batchSize) return;
    }
  };
  const row = (outcome: 'success' | 'failure') => ({
    tenantId: null,
    userId: null,
    mandateId: null,
    cardId: null,
    event: 'data_purged' as const,
    outcome,
    actor: 'system',
    reason: `tokens=${counts.tokens},mandates=${counts.mandates},cards=${counts.cards},audit=${counts.audit}`,
    tokenHashPrefix: null,
    requesterIp: null,
    requestId: null,
    at: now,
  });

  try {
    await drain('tokens', (limit) => store.purgeRevealTokens(cutoff, limit));
    await drain('mandates', (limit) => store.purgeMandates(cutoff, limit));
    await drain('cards', (limit) => store.purgeInactiveCards(cutoff, limit));
    await drain('audit', (limit) => audit.purgeBefore(auditCutoff, limit));
    if (deps.vault?.storesExternally) await retryMetadataDeletes(store, deps.vault, logger);
  } catch (err) {
    // What was deleted before the failure stays deleted, so it is put on record too.
    await recordBestEffort(audit, row('failure'));
    throw err;
  }
  await audit.record(row('success'));
  logger?.info({ ...counts }, 'data_purged');
  return counts;
}

export interface PurgeSchedule {
  run: () => Promise<unknown>;
  logger: FastifyBaseLogger;
}

/**
 * Runs the purge shortly after the call and then every 24 hours. A failed run is logged and
 * the next one still happens. The timers never keep the process alive. Returns the function
 * that stops the schedule.
 */
export function schedulePurge({ run, logger }: PurgeSchedule): () => void {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const arm = (delayMs: number): void => {
    timer = setTimeout(() => {
      void run()
        .catch((err: unknown) => {
          logger.error({ error: describeError(err) }, 'data_purge_failed');
        })
        .then(() => {
          if (!stopped) arm(DAY_MS);
        });
    }, delayMs);
    timer.unref();
  };
  arm(FIRST_RUN_DELAY_MS);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
