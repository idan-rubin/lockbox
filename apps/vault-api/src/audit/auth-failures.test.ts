import { describe, expect, it } from 'vitest';
import { makeClock } from '../test-helpers.js';
import { AuthFailureLimiter } from './auth-failures.js';

function take(limiter: AuthFailureLimiter, address: string, times: number): boolean[] {
  return Array.from({ length: times }, () => limiter.allowRow(address));
}

describe('AuthFailureLimiter', () => {
  it('allows a fixed number of rows for one address in each minute', () => {
    const clock = makeClock();
    const limiter = new AuthFailureLimiter(clock.now, { rowsPerMinute: 2 });

    expect(take(limiter, '203.0.113.1', 3)).toEqual([true, true, false]);
    expect(take(limiter, '203.0.113.2', 1)).toEqual([true]);
    clock.advanceSeconds(59);
    expect(take(limiter, '203.0.113.1', 1)).toEqual([false]);
    clock.advanceSeconds(1);
    expect(take(limiter, '203.0.113.1', 3)).toEqual([true, true, false]);

    expect(limiter.total).toBe(8);
    expect(limiter.unrecorded).toBe(3);
  });

  it('tracks a bounded number of addresses and forgets the oldest first', () => {
    const clock = makeClock();
    const limiter = new AuthFailureLimiter(clock.now, { rowsPerMinute: 1, maxAddresses: 2 });

    expect(take(limiter, 'a', 2)).toEqual([true, false]);
    clock.advanceSeconds(1);
    expect(take(limiter, 'b', 2)).toEqual([true, false]);
    expect(limiter.tracked).toBe(2);

    // A third address pushes out `a`, the one tracked longest; `b` keeps its spent budget.
    expect(take(limiter, 'c', 1)).toEqual([true]);
    expect(limiter.tracked).toBe(2);
    expect(take(limiter, 'b', 1)).toEqual([false]);
    expect(take(limiter, 'a', 1)).toEqual([true]);
    expect(limiter.tracked).toBe(2);
  });

  it('allows a fixed number of rows a minute for all addresses together', () => {
    const clock = makeClock();
    const limiter = new AuthFailureLimiter(clock.now, {
      rowsPerMinute: 2,
      processRowsPerMinute: 3,
    });

    expect(take(limiter, 'a', 2)).toEqual([true, true]);
    expect(take(limiter, 'b', 2)).toEqual([true, false]);
    expect(limiter.allowSharedRow()).toBe(false);
    clock.advanceSeconds(59);
    expect(take(limiter, 'c', 1)).toEqual([false]);
    clock.advanceSeconds(1);
    expect(limiter.allowSharedRow()).toBe(true);
    expect(take(limiter, 'd', 3)).toEqual([true, true, false]);

    expect(limiter.total).toBe(10);
    expect(limiter.unrecorded).toBe(4);
  });

  it('spends no address budget on a row that the budget of all addresses refused', () => {
    const clock = makeClock();
    const limiter = new AuthFailureLimiter(clock.now, {
      rowsPerMinute: 1,
      processRowsPerMinute: 1,
    });

    expect(take(limiter, 'a', 1)).toEqual([true]);
    clock.advanceSeconds(30);
    expect(take(limiter, 'b', 1)).toEqual([false]);
    clock.advanceSeconds(30);
    // The minute of all addresses is over; the one `b` started 30 seconds ago is not.
    expect(take(limiter, 'b', 1)).toEqual([true]);
  });

  it('counts rows that have no address budget against the budget of all addresses', () => {
    const clock = makeClock();
    const limiter = new AuthFailureLimiter(clock.now, { processRowsPerMinute: 2 });

    expect([limiter.allowSharedRow(), limiter.allowSharedRow()]).toEqual([true, true]);
    expect(limiter.allowSharedRow()).toBe(false);
    expect(take(limiter, '203.0.113.1', 1)).toEqual([false]);
    expect(limiter.tracked).toBe(1);

    expect(limiter.total).toBe(4);
    expect(limiter.unrecorded).toBe(2);
  });

  it('allows 600 rows a minute for all addresses together unless told otherwise', () => {
    const limiter = new AuthFailureLimiter(makeClock().now);
    const allowed = Array.from({ length: 700 }, (_, i) => limiter.allowRow(`198.51.100.${i}`));
    expect(allowed.filter(Boolean)).toHaveLength(600);
    expect(allowed.slice(0, 600)).not.toContain(false);
    expect(limiter.unrecorded).toBe(100);
  });

  it('allows 20 rows a minute and tracks 10,000 addresses unless told otherwise', () => {
    const limiter = new AuthFailureLimiter(makeClock().now);
    expect(take(limiter, '203.0.113.1', 21).filter(Boolean)).toHaveLength(20);
    for (let i = 0; i < 10_050; i++) limiter.allowRow(`198.51.100.${i}`);
    expect(limiter.tracked).toBe(10_000);
  });
});
