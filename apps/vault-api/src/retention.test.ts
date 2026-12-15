import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AuditRecord, InMemoryAuditStore } from './audit/store.js';
import { purgeExpired, schedulePurge } from './retention.js';
import { InMemoryStore } from './store/memory.js';
import { cardRecord, insertTestCard } from './store/test-cards.js';
import { insertTestRevealToken, saveTestRevealToken } from './store/test-tokens.js';
import type { CardRecord, MandateRecord, RevealTokenRecord } from './store/types.js';

const TENANT = 'tenant-a';
const NOW = new Date('2030-06-01T03:00:00.000Z');
const DAY_MS = 86_400_000;
const PERIODS = { retentionDays: 90, auditRetentionDays: 400 };

function daysAgo(days: number): Date {
  return new Date(NOW.getTime() - days * DAY_MS);
}

function mandate(overrides: Partial<MandateRecord> = {}): MandateRecord {
  return {
    id: randomUUID(),
    tenantId: TENANT,
    userId: 'user-1',
    cardId: null,
    product: 'p',
    price: '1.00',
    currency: 'USD',
    merchant: 'm',
    merchantLink: 'https://m.example',
    productDescription: 'd',
    mode: 'test',
    requestId: randomUUID(),
    createdAt: daysAgo(91),
    ...overrides,
  };
}

function revealToken(overrides: Partial<RevealTokenRecord> = {}): RevealTokenRecord {
  return {
    tokenHash: randomUUID(),
    keyId: randomUUID(),
    tenantId: TENANT,
    userId: 'user-1',
    mandateId: randomUUID(),
    cardId: randomUUID(),
    expiresAt: daysAgo(91),
    consumedAt: null,
    createdAt: daysAgo(91),
    ...overrides,
  };
}

function deletedCard(updatedAt: Date): CardRecord {
  return cardRecord({
    tenantId: TENANT,
    vaultRef: '',
    last4: '',
    expMonth: 0,
    expYear: 0,
    isActive: false,
    updatedAt,
  });
}

function auditRow(at: Date): AuditRecord {
  return {
    tenantId: TENANT,
    userId: 'user-1',
    mandateId: null,
    cardId: null,
    event: 'card_saved',
    outcome: 'success',
    at,
  };
}

function captureLogger() {
  const lines: Record<string, unknown>[] = [];
  const stream = {
    write: (line: string) => lines.push(JSON.parse(line) as Record<string, unknown>),
  };
  return { logger: Fastify({ logger: { level: 'info', stream } }).log, lines };
}

function setup() {
  const store = new InMemoryStore();
  const audit = new InMemoryAuditStore();
  const { logger, lines } = captureLogger();
  return { store, audit, logger, lines, deps: { store, audit, logger } };
}

const PURGE_ROW = {
  tenantId: null,
  userId: null,
  mandateId: null,
  cardId: null,
  event: 'data_purged',
  actor: 'system',
  at: NOW,
};

describe('purgeExpired', () => {
  it('deletes what is past its retention period and leaves the rest', async () => {
    const { store, audit, deps } = setup();
    // A deleted card, the mandate that names it and the token that names both: all too old.
    const oldCard = deletedCard(daysAgo(91));
    const oldMandate = mandate({ cardId: oldCard.id });
    const oldToken = revealToken({ mandateId: oldMandate.id, cardId: oldCard.id });
    const recentMandate = mandate({ createdAt: daysAgo(89) });
    const recentToken = revealToken({ mandateId: recentMandate.id, expiresAt: daysAgo(89) });
    const recentCard = deletedCard(daysAgo(89));
    const activeCard = cardRecord({
      isDefault: true,
      tenantId: TENANT,
      cardholderName: 'Test Cardholder',
      createdAt: daysAgo(900),
      updatedAt: daysAgo(900),
    });
    for (const card of [oldCard, recentCard, activeCard]) await insertTestCard(store, card);
    for (const m of [oldMandate, recentMandate]) await store.insertMandate(m);
    for (const token of [oldToken, revealToken({ mandateId: oldMandate.id }), recentToken])
      await saveTestRevealToken(store, token);
    for (const days of [500, 401, 399]) await audit.record(auditRow(daysAgo(days)));

    const counts = await purgeExpired(deps, NOW, PERIODS);

    expect(counts).toEqual({ tokens: 2, mandates: 1, cards: 1, audit: 2 });
    expect(await store.getRevealToken(oldToken.tokenHash)).toBeNull();
    expect(await store.getRevealToken(recentToken.tokenHash)).not.toBeNull();
    expect(await store.getMandate(TENANT, oldMandate.id)).toBeNull();
    expect(await store.getMandate(TENANT, recentMandate.id)).not.toBeNull();
    expect(await store.purgeInactiveCards(daysAgo(0), 10)).toBe(1);
    expect(await store.listActiveCards(TENANT, activeCard.userId)).toEqual([activeCard]);
    expect(audit.events.map((e) => e.event)).toEqual(['card_saved', 'data_purged']);
  });

  it('records the purge as one audit row that holds nothing but the counts', async () => {
    const { store, audit, deps, lines } = setup();
    await insertTestRevealToken(store, revealToken());

    await purgeExpired(deps, NOW, PERIODS);

    expect(audit.events).toEqual([
      {
        ...PURGE_ROW,
        outcome: 'success',
        reason: 'tokens=1,mandates=1,cards=0,audit=0',
        tokenHashPrefix: null,
        requesterIp: null,
        requestId: null,
      },
    ]);
    expect(lines).toEqual([
      expect.objectContaining({
        level: 30,
        msg: 'data_purged',
        tokens: 1,
        mandates: 1,
        cards: 0,
        audit: 0,
      }),
    ]);
  });

  it('records a purge that found nothing to delete', async () => {
    const { audit, deps } = setup();
    expect(await purgeExpired(deps, NOW, PERIODS)).toEqual({
      tokens: 0,
      mandates: 0,
      cards: 0,
      audit: 0,
    });
    expect(audit.events).toEqual([
      expect.objectContaining({ ...PURGE_ROW, reason: 'tokens=0,mandates=0,cards=0,audit=0' }),
    ]);
  });

  it('deletes in batches until a batch comes back short', async () => {
    const { store, deps } = setup();
    const old = mandate();
    await store.insertMandate(old);
    for (let i = 0; i < 5; i += 1) {
      await saveTestRevealToken(store, revealToken({ mandateId: old.id }));
    }
    const purgeTokens = vi.spyOn(store, 'purgeRevealTokens');
    const purgeMandates = vi.spyOn(store, 'purgeMandates');

    const counts = await purgeExpired({ ...deps, batchSize: 2 }, NOW, PERIODS);

    expect(counts.tokens).toBe(5);
    expect(purgeTokens.mock.calls).toEqual([
      [daysAgo(90), 2],
      [daysAgo(90), 2],
      [daysAgo(90), 2],
    ]);
    expect(purgeMandates.mock.calls).toEqual([[daysAgo(90), 2]]);
  });

  it('records what it had deleted when a later step fails, and reports the failure', async () => {
    const { store, audit, deps, lines } = setup();
    await insertTestRevealToken(store, revealToken());
    const failure = new Error('store unavailable');
    vi.spyOn(store, 'purgeMandates').mockRejectedValue(failure);

    await expect(purgeExpired(deps, NOW, PERIODS)).rejects.toBe(failure);

    expect(audit.events).toEqual([
      expect.objectContaining({
        ...PURGE_ROW,
        outcome: 'failure',
        reason: 'tokens=1,mandates=0,cards=0,audit=0',
      }),
    ]);
    expect(lines).toEqual([]);
  });

  it('reports the first failure when the audit row of a failed purge cannot be written either', async () => {
    const { store, audit, deps } = setup();
    const failure = new Error('store unavailable');
    vi.spyOn(store, 'purgeRevealTokens').mockRejectedValue(failure);
    vi.spyOn(audit, 'record').mockRejectedValue(new Error('audit store unavailable'));

    await expect(purgeExpired(deps, NOW, PERIODS)).rejects.toBe(failure);
  });

  it('fails when the audit row of a finished purge cannot be written', async () => {
    const { audit, deps, lines } = setup();
    const failure = new Error('audit store unavailable');
    vi.spyOn(audit, 'record').mockRejectedValue(failure);

    await expect(purgeExpired(deps, NOW, PERIODS)).rejects.toBe(failure);
    expect(lines).toEqual([]);
  });
});

describe('schedulePurge', () => {
  const FIRST_MS = 60_000;

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('runs once a minute after it starts and then every 24 hours', async () => {
    const run = vi.fn(() => Promise.resolve());
    const { logger } = captureLogger();
    schedulePurge({ run, logger });

    await vi.advanceTimersByTimeAsync(FIRST_MS - 1);
    expect(run).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(DAY_MS - 1);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('logs a failed run without the statement or its values and keeps the schedule', async () => {
    const failure = Object.assign(new Error('Failed query: delete from "cards"\nparams: bound'), {
      query: 'delete from "cards"',
      params: ['bound'],
      cause: Object.assign(new Error('timeout'), { code: '57014', severity: 'ERROR' }),
    });
    const run = vi.fn(() => Promise.reject(failure));
    const { logger, lines } = captureLogger();
    schedulePurge({ run, logger });

    await vi.advanceTimersByTimeAsync(FIRST_MS);
    expect(lines).toEqual([expect.objectContaining({ level: 50, msg: 'data_purge_failed' })]);
    const logged = JSON.stringify(lines[0]);
    expect(String(lines[0]?.error)).toMatch(/^Error: database error 57014\n\s+at /);
    expect(logged).not.toContain('bound');
    expect(logged).not.toContain('delete from');

    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('runs no more once it is stopped, also when stopped during a run', async () => {
    const run = vi.fn(() => Promise.resolve());
    const { logger } = captureLogger();
    const stop = schedulePurge({ run, logger });
    stop();
    await vi.advanceTimersByTimeAsync(FIRST_MS + DAY_MS);
    expect(run).toHaveBeenCalledTimes(0);
    expect(vi.getTimerCount()).toBe(0);

    let finish: () => void = () => undefined;
    const slow = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const stopSlow = schedulePurge({ run: slow, logger });
    await vi.advanceTimersByTimeAsync(FIRST_MS);
    expect(slow).toHaveBeenCalledTimes(1);
    stopSlow();
    finish();
    await vi.advanceTimersByTimeAsync(2 * DAY_MS);
    expect(slow).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never keeps the process alive with its timers', async () => {
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const { logger } = captureLogger();
    const stop = schedulePurge({ run: () => Promise.resolve(), logger });
    await vi.advanceTimersByTimeAsync(FIRST_MS);

    expect(timers.mock.results).toHaveLength(2);
    for (const { value } of timers.mock.results) {
      expect((value as NodeJS.Timeout).hasRef()).toBe(false);
    }
    stop();
  });
});
