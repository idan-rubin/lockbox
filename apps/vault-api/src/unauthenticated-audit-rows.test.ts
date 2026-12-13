import type { ApiError, RequestRevealTokenResponse } from '@lockbox/types';
import { describe, expect, it } from 'vitest';
import { type AuditRecord, InMemoryAuditStore } from './audit/store.js';
import {
  buildTestApp,
  makeClock,
  requestRevealToken,
  reveal,
  setupRevealableCard,
  type TestApp,
  SECRET_KEY_ID,
  skHeaders,
  TENANT_ID,
  USER_ID,
} from './test-helpers.js';

// The rows a minute the process writes for callers without accepted credentials.
const CEILING = 600;

function eventsNamed(audit: InMemoryAuditStore, event: string): AuditRecord[] {
  return audit.events.filter((e) => e.event === event);
}

/** One address for each number, all in one IPv6 /64. */
function address(i: number): string {
  return `2001:db8:0:1::${(i + 1).toString(16)}`;
}

async function failSignIn(app: TestApp, remoteAddress: string): Promise<void> {
  const res = await app.inject({ method: 'GET', url: '/api/iframe/cards', remoteAddress });
  if (res.statusCode !== 401) throw new Error(`sign-in answered ${res.statusCode}`);
}

async function revealUnknownToken(app: TestApp, i: number): Promise<void> {
  const res = await reveal(app, `no-such-token-${i}`, address(i));
  if (res.statusCode !== 401) throw new Error(`reveal answered ${res.statusCode}`);
}

describe('audit rows for callers without accepted credentials', () => {
  it('writes at most 600 rows a minute for failed sign-ins from 3,000 addresses', async () => {
    const audit = new InMemoryAuditStore();
    const { app, authFailures } = await buildTestApp(makeClock(), audit);

    for (let i = 0; i < 3_000; i++) await failSignIn(app, address(i));

    const rows = eventsNamed(audit, 'auth_failed');
    expect(rows).toHaveLength(CEILING);
    expect(rows.at(-1)?.requesterIp).toBe(address(CEILING - 1));
    expect(authFailures.total).toBe(3_000);
    expect(authFailures.unrecorded).toBe(3_000 - CEILING);
    await app.close();
  }, 60_000);

  it('writes at most 600 rows a minute for reveals with tokens nobody issued, from many addresses', async () => {
    const audit = new InMemoryAuditStore();
    const { app, authFailures } = await buildTestApp(makeClock(), audit);

    const within = await reveal(app, 'no-such-token', address(0));
    for (let i = 1; i < 699; i++) await revealUnknownToken(app, i);
    const over = await reveal(app, 'no-such-token', address(699));

    const rows = eventsNamed(audit, 'reveal_failed');
    expect(rows).toHaveLength(CEILING);
    expect(rows.every((row) => row.tenantId === null)).toBe(true);
    expect(authFailures.total).toBe(700);
    expect(authFailures.unrecorded).toBe(100);
    // The caller cannot tell whether its reveal was written to the trail.
    expect(over.statusCode).toBe(401);
    expect(over.json<ApiError>().error.code).toBe('reveal_token_invalid');
    expect(over.body).toBe(within.body);
    await app.close();
  }, 60_000);

  it('counts both kinds of row against one budget and has it again after a minute', async () => {
    const audit = new InMemoryAuditStore();
    const clock = makeClock();
    const { app, authFailures } = await buildTestApp(clock, audit);

    for (let i = 0; i < 300; i++) await failSignIn(app, address(i));
    for (let i = 300; i < 650; i++) await revealUnknownToken(app, i);
    await failSignIn(app, address(650));
    expect(eventsNamed(audit, 'auth_failed')).toHaveLength(300);
    expect(eventsNamed(audit, 'reveal_failed')).toHaveLength(300);
    expect(authFailures.unrecorded).toBe(51);

    clock.advanceSeconds(59);
    await failSignIn(app, address(651));
    await revealUnknownToken(app, 652);
    expect(audit.events).toHaveLength(CEILING);

    clock.advanceSeconds(1);
    await failSignIn(app, address(653));
    await revealUnknownToken(app, 654);
    expect(eventsNamed(audit, 'auth_failed')).toHaveLength(301);
    expect(eventsNamed(audit, 'reveal_failed')).toHaveLength(301);
    expect(authFailures.unrecorded).toBe(53);
    await app.close();
  }, 60_000);

  it('still writes the rows of sign-ins with a key it knows when the budget is spent', async () => {
    const audit = new InMemoryAuditStore();
    const clock = makeClock();
    const { app, store } = await setupRevealableCard(clock, audit);
    for (let i = 0; i <= CEILING; i++) await revealUnknownToken(app, i);
    expect(eventsNamed(audit, 'reveal_failed')).toHaveLength(CEILING);
    await store.revokeApiKey(SECRET_KEY_ID, clock.now());

    const res = await app.inject({
      method: 'GET',
      url: '/api/iframe/cards',
      headers: skHeaders,
      remoteAddress: '198.51.100.7',
    });

    expect(res.statusCode).toBe(401);
    expect(eventsNamed(audit, 'auth_failed')).toEqual([
      expect.objectContaining({ reason: 'revoked_api_key', requesterIp: '198.51.100.7' }),
    ]);
    await app.close();
  }, 60_000);

  it('still writes the rows of failed reveals that name a tenant when the budget is spent', async () => {
    const audit = new InMemoryAuditStore();
    const { app, mandateId, authFailures } = await setupRevealableCard(makeClock(), audit);
    const minted = (await requestRevealToken(app, mandateId)).json<RequestRevealTokenResponse>();
    for (let i = 0; i <= CEILING; i++) await revealUnknownToken(app, i);
    expect(eventsNamed(audit, 'reveal_failed')).toHaveLength(CEILING);

    const otherUser = await app.inject({
      method: 'GET',
      url: '/api/v1/wallet/reveal_card_details',
      headers: { authorization: `Bearer ${minted.reveal_token}`, 'x-user-id': 'user-2' },
    });
    expect(otherUser.statusCode).toBe(401);
    expect((await reveal(app, minted.reveal_token)).statusCode).toBe(200);
    expect((await reveal(app, minted.reveal_token)).statusCode).toBe(401);

    expect(eventsNamed(audit, 'reveal_failed').slice(CEILING)).toEqual([
      expect.objectContaining({
        tenantId: TENANT_ID,
        userId: USER_ID,
        presentedUserId: 'user-2',
        reason: 'reveal_token_invalid',
      }),
      expect.objectContaining({
        tenantId: TENANT_ID,
        userId: USER_ID,
        reason: 'reveal_token_consumed',
      }),
    ]);
    expect(authFailures.total).toBe(CEILING + 1);
    expect(authFailures.unrecorded).toBe(1);
    await app.close();
  }, 60_000);
});
