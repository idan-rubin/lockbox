import type { RequestRevealTokenResponse } from '@lockbox/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type AuditRecord, InMemoryAuditStore } from './audit/store.js';
import {
  buildTestApp,
  makeClock,
  requestRevealToken,
  reveal,
  setupRevealableCard,
  TENANT_ID,
  USER_ID,
} from './test-helpers.js';

const logged = vi.hoisted(() => ({ lines: [] as string[] }));

// Capture real JSON lines, including the serializers and redaction used by the server.
vi.mock(import('./logging.js'), async (importOriginal) => {
  const logging = await importOriginal();
  return {
    ...logging,
    buildLoggerOptions(config) {
      const options = logging.buildLoggerOptions({ ...config, NODE_ENV: 'development' });
      if (typeof options !== 'object') throw new Error('logging is off');
      return { ...options, stream: { write: (line: string) => logged.lines.push(line) } };
    },
  };
});

interface LogEntry {
  level: number;
  msg: string;
  [key: string]: unknown;
}

function entries(msg: string): LogEntry[] {
  return logged.lines
    .map((line) => JSON.parse(line) as LogEntry)
    .filter((entry) => entry.msg === msg);
}

beforeEach(() => {
  logged.lines.length = 0;
});

describe('app log: request and user data', () => {
  it('keeps unverified user IDs out of audit records and all user IDs out of log lines', async () => {
    const audit = new InMemoryAuditStore();
    const { app, mandateId } = await setupRevealableCard(makeClock(), audit);
    const minted = (await requestRevealToken(app, mandateId)).json<RequestRevealTokenResponse>();
    const headers = { 'x-user-id': 'unverified-user-marker', 'request-id': 'request-id-marker' };
    const signIn = await app.inject({ method: 'GET', url: '/api/iframe/cards', headers });
    expect(signIn.statusCode).toBe(401);
    expect((await reveal(app, 'unknown-token-marker')).statusCode).toBe(401);
    expect((await reveal(app, minted.reveal_token)).statusCode).toBe(200);
    expect((await reveal(app, minted.reveal_token)).statusCode).toBe(401);
    await app.close();

    expect(
      audit.events.slice(-4).map((row) => [row.event, row.userId, row.presentedUserId]),
    ).toEqual([
      ['auth_failed', null, null],
      ['reveal_failed', null, null],
      ['reveal_succeeded', USER_ID, USER_ID],
      ['reveal_failed', USER_ID, null],
    ]);
    expect(JSON.stringify(audit.events)).not.toContain(headers['x-user-id']);
    expect(JSON.stringify(audit.events)).not.toContain(headers['request-id']);
    const logs = logged.lines.join('');
    for (const value of [
      headers['x-user-id'],
      headers['request-id'],
      USER_ID,
      'unknown-token-marker',
      minted.reveal_token,
    ]) {
      expect(logs).not.toContain(value);
    }
    expect(entries('audit_event')).toHaveLength(audit.events.length);
  });

  it('logs the route template without raw URLs or header values, including on 404', async () => {
    const { app } = await buildTestApp();
    const res = await app.inject({
      method: 'GET',
      url: '/api/iframe/cards?name=query-marker',
      headers: { host: 'host-marker.example', 'accept-version': 'version-marker' },
    });
    expect(res.statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/path-marker' })).statusCode).toBe(404);
    await app.close();

    expect(entries('incoming request')[0]?.req).toEqual({
      method: 'GET',
      url: '/api/iframe/cards',
    });
    expect(logged.lines.join('')).not.toMatch(/(host|query|path|version)-marker/);
  });
});

describe('app log: authentication failures', () => {
  it('logs every failure at warn level with its reason, also the ones it writes no row for', async () => {
    const { app, authFailures } = await buildTestApp();
    const remoteAddress = '203.0.113.30';
    for (let i = 0; i < 22; i++) {
      await app.inject({
        method: 'GET',
        url: '/api/iframe/cards',
        headers: { 'x-lockbox-session': 'not-a-session-token' },
        remoteAddress,
      });
    }
    await app.close();

    const failures = entries('auth_failed');
    expect(failures).toHaveLength(22);
    expect(authFailures.unrecorded).toBe(2);
    for (const failure of failures) {
      expect(failure).toMatchObject({
        level: 40,
        reason: 'invalid_session',
        ip: remoteAddress,
        requestId: expect.any(String) as string,
      });
    }
    expect(new Set(failures.map((failure) => failure.requestId)).size).toBe(22);
    expect(logged.lines.join('')).not.toContain('not-a-session-token');
  });

  it('says on each line whether a row followed, with the running count of unrecorded failures', async () => {
    const { app } = await buildTestApp();
    for (let i = 0; i < 22; i++) {
      await app.inject({
        method: 'GET',
        url: '/api/iframe/cards',
        headers: { 'x-lockbox-session': 'not-a-session-token', 'x-user-id': 'user-1' },
        remoteAddress: '203.0.113.31',
      });
    }
    await app.close();

    const failures = entries('auth_failed');
    expect(failures.map(({ recorded, unrecorded }) => ({ recorded, unrecorded }))).toEqual([
      ...Array.from({ length: 20 }, () => ({ recorded: true, unrecorded: 0 })),
      { recorded: false, unrecorded: 1 },
      { recorded: false, unrecorded: 2 },
    ]);
    const rows = entries('audit_event').filter((entry) => entry.event === 'auth_failed');
    expect(rows).toHaveLength(20);
    // Nothing of the caller but its address: no user id and nothing of the token.
    for (const failure of failures) {
      expect(Object.keys(failure).sort()).toEqual([
        'hostname',
        'ip',
        'level',
        'msg',
        'pid',
        'reason',
        'recorded',
        'reqId',
        'requestId',
        'time',
        'unrecorded',
      ]);
    }
  });
});

describe('app log: reveals with a token that names no tenant', () => {
  it('logs each reveal it writes no row for, with the running count of unrecorded failures', async () => {
    const { app } = await buildTestApp();
    const address = (i: number) => `2001:db8:0:1::${(i + 1).toString(16)}`;
    for (let i = 0; i < 602; i++) await reveal(app, `no-such-token-${i}`, address(i));
    await app.close();

    const recorded = entries('audit_event').filter((entry) => entry.event === 'reveal_failed');
    expect(recorded).toHaveLength(600);
    const line = { level: 40, reason: 'reveal_token_invalid', recorded: false };
    expect(entries('reveal_failed')).toEqual([
      expect.objectContaining({ ...line, ip: address(600), unrecorded: 1 }),
      expect.objectContaining({ ...line, ip: address(601), unrecorded: 2 }),
    ]);
    for (const entry of entries('reveal_failed')) {
      expect(entry.requestId).toEqual(expect.any(String));
      expect(Object.keys(entry).sort()).toEqual([
        'hostname',
        'ip',
        'level',
        'msg',
        'pid',
        'reason',
        'recorded',
        'requestId',
        'time',
        'unrecorded',
      ]);
    }
    expect(logged.lines.join('')).not.toContain('no-such-token');
  }, 60_000);
});

describe('app log: reveal volume', () => {
  const clock = makeClock();

  function revealed(): AuditRecord {
    return {
      tenantId: TENANT_ID,
      userId: 'some-user',
      mandateId: null,
      cardId: null,
      event: 'reveal_succeeded',
      outcome: 'success',
      at: clock.now(),
    };
  }

  async function appWithCapOfFive() {
    const audit = new InMemoryAuditStore();
    const built = await setupRevealableCard(clock, audit, {
      env: { LOCKBOX_REVEAL_DAILY_CAP: '5' },
    });
    return { ...built, audit };
  }

  it('logs a warning with the tenant, the count and the cap from 80 percent of the cap', async () => {
    const { app, audit, mandateId } = await appWithCapOfFive();
    for (let i = 0; i < 3; i += 1) await audit.record(revealed());
    expect((await requestRevealToken(app, mandateId)).statusCode).toBe(200);
    expect(entries('reveal_volume_alert')).toEqual([]);

    await audit.record(revealed());
    expect((await requestRevealToken(app, mandateId)).statusCode).toBe(200);

    expect(entries('reveal_volume_alert')).toEqual([
      expect.objectContaining({ level: 40, tenantId: TENANT_ID, count: 4, cap: 5 }),
    ]);
    expect(entries('reveal_cap_reached')).toEqual([]);
  });

  it('logs an error with the tenant and the count once the cap is reached', async () => {
    const { app, audit, mandateId } = await appWithCapOfFive();
    for (let i = 0; i < 5; i += 1) await audit.record(revealed());

    expect((await requestRevealToken(app, mandateId)).statusCode).toBe(429);

    expect(entries('reveal_cap_reached')).toEqual([
      expect.objectContaining({ level: 50, tenantId: TENANT_ID, count: 5 }),
    ]);
    expect(entries('reveal_volume_alert')).toEqual([]);
  });

  it('logs an error when the count cannot be read', async () => {
    const { app, audit, mandateId } = await appWithCapOfFive();
    vi.spyOn(audit, 'countSince').mockRejectedValue(new Error('audit store unavailable'));

    expect((await requestRevealToken(app, mandateId)).statusCode).toBe(503);

    expect(entries('reveal_count_unavailable')).toEqual([
      expect.objectContaining({ level: 50, tenantId: TENANT_ID }),
    ]);
  });
});
