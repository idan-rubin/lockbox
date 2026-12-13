import { afterEach, describe, expect, it } from 'vitest';
import {
  RUNNING,
  VALUES,
  type Values,
  appliedSecret,
  changedNothing,
  cleanup,
  sandbox,
} from './deploy-sandbox.js';

afterEach(cleanup);

const session = {
  DATABASE_URL: VALUES.prod.DATABASE_URL,
  LOCKBOX_SESSION_SECRET: 'a'.repeat(64),
};
const live = { ...session, REDIS_URL: VALUES.prod.REDIS_URL };
const localKey = { ...live, LOCKBOX_KMS_SECRET: 'c'.repeat(64) };
const oldRedis = { ...session, REDIS_URL: 'rediss://:pw@old-cache.example.test:6379' };
const previous = 'b'.repeat(64);
const stopped = { ...RUNNING.transit, STUB_REPLICAS: '0' };
const external = { ...live, LOCKBOX_VAULT_PROVIDER: 'provider-backed' };

function expectRefusal(held: Record<string, string>, settings: Values) {
  const box = sandbox();
  box.liveSecret(held);
  const run = box.deploy('prod', settings);

  expect(run.status).toBe(1);
  expect(changedNothing(run.calls)).toBe(true);
  expect(run.calls).not.toContain(' scale ');
  expect(box.secret()).toEqual(held);
  return run;
}

describe('deploy.sh production cutovers', { timeout: 60_000 }, () => {
  it.each([
    {
      source: 'the Deployment',
      held: live,
      settings: { ...stopped, STUB_LIVE_PROVIDER: 'provider-backed' },
    },
    {
      source: 'the Secret via envFrom',
      held: external,
      settings: { ...stopped, STUB_LIVE_PROVIDER: '' },
    },
    { source: 'the Secret after the Deployment was removed', held: external, settings: {} },
  ])('refuses provider-backed storage declared in $source', ({ held, settings }) => {
    expect(expectRefusal(held, settings).output).toContain('provider-backed');
  });

  it.each([
    { change: 'local KMS to Transit', held: localKey, running: RUNNING.local },
    { change: 'Redis server', held: { REDIS_URL: oldRedis.REDIS_URL }, running: RUNNING.transit },
  ])(
    'requires zero replicas and no remaining vault pods for a change of $change',
    ({ held, running }) => {
      const active = expectRefusal(held, { ...running, STUB_REPLICAS: '2' });
      expect(active.output).toContain('stop the vault');

      const scaledDown = { ...running, STUB_REPLICAS: '0' };
      const terminating = expectRefusal(held, {
        ...scaledDown,
        STUB_REMAINING_PODS: 'pod/vault-api-terminating\n',
      });
      expect(terminating.output).toContain('wait for all old vault pods');
      const failed = expectRefusal(held, { ...scaledDown, STUB_DRAIN_GET_FAIL: '1' });
      expect(failed.output).toContain('could not check');
    },
  );

  it('keeps the session signer when a stopped local vault moves to Transit on the same Redis', () => {
    const box = sandbox();
    box.liveSecret(localKey);

    const run = box.deploy('prod', RUNNING.local);
    expect(run.status).toBe(0);
    const lastCheck = run.calls.lastIndexOf('get pods -n lockbox -l app=vault-api -o name');
    expect(lastCheck).toBeGreaterThan(run.calls.lastIndexOf('docker push'));
    expect(lastCheck).toBeLessThan(run.calls.indexOf(' apply '));
    expect(box.secret()).toMatchObject({
      ...live,
      LOCKBOX_KMS_PREVIOUS_SECRET: localKey.LOCKBOX_KMS_SECRET,
    });
  });

  it('allows an ordinary Transit rollout with live pods and keeps the session signer', () => {
    const box = sandbox();
    box.liveSecret(live);

    const run = box.deploy('prod', { ...RUNNING.transit, STUB_DRAIN_GET_FAIL: '1' });

    expect(run.status).toBe(0);
    expect(run.calls).not.toContain(' scale ');
    expect(box.secret()).toMatchObject(live);
  });

  it.each([
    // kubectl apply alone cannot remove a previous signer added by hand.
    { change: 'server', held: { ...oldRedis, LOCKBOX_SESSION_PREVIOUS_SECRET: previous } },
    { change: 'TLS', held: { ...session, REDIS_URL: 'redis://:pw@cache.example.test:6379' } },
    {
      change: 'password',
      held: { ...session, REDIS_URL: 'rediss://:old@cache.example.test:6379' },
    },
    { change: 'unknown previous address', held: session },
  ])('invalidates old sessions on a Redis change ($change)', ({ held }) => {
    const box = sandbox();
    box.liveSecret(held);

    const run = box.deploy('prod', stopped);

    expect(run.status).toBe(0);
    const secret = box.secret();
    expect(secret.REDIS_URL).toBe(live.REDIS_URL);
    expect(secret.LOCKBOX_SESSION_SECRET).toMatch(/^[0-9a-f]{64}$/);
    expect([session.LOCKBOX_SESSION_SECRET, previous]).not.toContain(secret.LOCKBOX_SESSION_SECRET);
    expect(appliedSecret(run.applied)).not.toHaveProperty('LOCKBOX_SESSION_PREVIOUS_SECRET');
    expect(secret).not.toHaveProperty('LOCKBOX_SESSION_PREVIOUS_SECRET');
  });

  it('refuses an operator-supplied previous signer when changing Redis', () => {
    const run = expectRefusal(oldRedis, { ...stopped, LOCKBOX_SESSION_PREVIOUS_SECRET: previous });
    expect(run.output).toContain('LOCKBOX_SESSION_PREVIOUS_SECRET');
    expect(run.output).not.toContain(previous);
  });
});
