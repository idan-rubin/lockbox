import { beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryAuditStore } from './audit/store.js';
import { InMemoryCvvStore } from './cvv/store.js';
import { buildTestApp, makeClock } from './test-helpers.js';

const logged = vi.hoisted(() => ({ lines: [] as string[] }));

// The test configuration switches logging off. This keeps what the app writes to its log.
vi.mock('./logging.js', () => ({
  buildLoggerOptions: () => ({
    level: 'info',
    stream: {
      write: (line: string) => {
        logged.lines.push(line);
      },
    },
  }),
}));

function degradedLines(): Record<string, unknown>[] {
  return logged.lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.msg === 'readiness_degraded');
}

async function setup() {
  const clock = makeClock();
  const cvv = new InMemoryCvvStore();
  const built = await buildTestApp(clock, new InMemoryAuditStore(), { options: { cvv } });
  const ready = () => built.app.inject({ method: 'GET', url: '/readyz' });
  return { ...built, cvv, clock, ready };
}

beforeEach(() => {
  logged.lines.length = 0;
});

describe('GET /readyz', () => {
  it('answers 200 with nothing but the status while every dependency answers', async () => {
    const { ready } = await setup();
    const res = await ready();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
    expect(degradedLines()).toEqual([]);
  });

  it('answers 503 with nothing but the status and names a database that is down in the log', async () => {
    const { ready, store } = await setup();
    vi.spyOn(store, 'ping').mockResolvedValue(false);
    const res = await ready();
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'degraded' });
    expect(degradedLines()).toEqual([expect.objectContaining({ level: 40, failed: ['store'] })]);
  });

  it('names every dependency that failed, however it failed', async () => {
    const { ready, store, cvv, vault } = await setup();
    vi.spyOn(store, 'ping').mockRejectedValue(new Error('connection refused'));
    vi.spyOn(cvv, 'ping').mockResolvedValue(false);
    vi.spyOn(vault, 'health').mockResolvedValue({ ok: false });
    const res = await ready();
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'degraded' });
    expect(degradedLines()).toEqual([
      expect.objectContaining({ level: 40, failed: ['vault', 'store', 'cvv'] }),
    ]);
    expect(logged.lines.join('')).not.toContain('connection refused');
  });

  it('asks the dependencies once in 5 seconds, however often it is called', async () => {
    const { ready, store, cvv, vault, clock } = await setup();
    const asked = [vi.spyOn(store, 'ping'), vi.spyOn(cvv, 'ping'), vi.spyOn(vault, 'health')];
    const calls = () => asked.map((spy) => spy.mock.calls.length);

    for (let i = 0; i < 3; i += 1) expect((await ready()).statusCode).toBe(200);
    expect(calls()).toEqual([1, 1, 1]);

    clock.advanceSeconds(4);
    expect((await ready()).statusCode).toBe(200);
    expect(calls()).toEqual([1, 1, 1]);

    clock.advanceSeconds(1);
    expect((await ready()).statusCode).toBe(200);
    expect(calls()).toEqual([2, 2, 2]);
  });

  it('keeps answering 503 from the last check, and logs it once, until 5 seconds have passed', async () => {
    const { ready, store, clock } = await setup();
    const ping = vi.spyOn(store, 'ping').mockResolvedValue(false);
    expect((await ready()).statusCode).toBe(503);
    ping.mockResolvedValue(true);

    clock.advanceSeconds(4);
    const cached = await ready();
    expect(cached.statusCode).toBe(503);
    expect(cached.json()).toEqual({ status: 'degraded' });
    expect(degradedLines()).toHaveLength(1);

    clock.advanceSeconds(1);
    expect((await ready()).statusCode).toBe(200);
    expect(degradedLines()).toHaveLength(1);
  });

  it('shares one check between requests that arrive together', async () => {
    const { ready, store } = await setup();
    const ping = vi.spyOn(store, 'ping');
    const answers = await Promise.all([ready(), ready(), ready(), ready(), ready()]);
    expect(answers.map((res) => res.statusCode)).toEqual([200, 200, 200, 200, 200]);
    expect(ping).toHaveBeenCalledTimes(1);
  });

  it('is exempt from the rate limit', async () => {
    const { ready, clock } = await setup();
    for (let i = 0; i < 130; i += 1) {
      clock.advanceSeconds(0.1);
      expect((await ready()).statusCode).toBe(200);
    }
  });
});
