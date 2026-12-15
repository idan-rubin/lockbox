import { afterEach, describe, expect, it } from 'vitest';
import {
  RUNNING,
  VALUES,
  type Values,
  appliedSecret,
  changedNothing,
  cleanup,
  liveVault,
  sandbox,
} from './deploy-sandbox.js';

afterEach(cleanup);

const live = liveVault();
const session = {
  DATABASE_URL: live.DATABASE_URL,
  LOCKBOX_SESSION_SECRET: live.LOCKBOX_SESSION_SECRET,
};
const withoutSigner = { DATABASE_URL: live.DATABASE_URL, REDIS_URL: live.REDIS_URL };
const localKey = { ...live, LOCKBOX_KMS_SECRET: 'c'.repeat(64) };
const oldRedis = { ...session, REDIS_URL: 'rediss://:pw@old-cache.example.test:6379' };
const previous = 'b'.repeat(64);
const stopped = { ...RUNNING.transit, STUB_REPLICAS: '0' };
const rotate = { ...RUNNING.transit, LOCKBOX_SESSION_PREVIOUS_SECRET: previous };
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
    {
      change: 'database, even after the operator confirmed the copy',
      held: { ...live, DATABASE_URL: VALUES.prod.DATABASE_URL.replace('db.', 'source.') },
      running: { ...RUNNING.transit, LOCKBOX_DATABASE_MOVED: 'true' },
    },
    {
      change: 'card metadata format',
      held: live,
      running: { ...RUNNING.transit, STUB_CARD_METADATA_FORMAT: '' },
    },
    {
      change: 'session token format',
      held: live,
      running: { ...RUNNING.transit, STUB_SESSION_FORMAT: '' },
    },
    {
      change: 'current signer without a previous signer',
      held: withoutSigner,
      running: RUNNING.transit,
    },
    { change: 'current signer keeping the previous signer', held: withoutSigner, running: rotate },
    { change: 'previous signer supplied separately', held: live, running: rotate },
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

  it('stops before applying a stale signer if another operator rotated it during the builds', () => {
    const box = sandbox();
    box.liveSecret(live);
    const rotated = 'r'.repeat(64);
    const run = box.deploy('prod', { ...RUNNING.transit, STUB_ROTATED_SIGNER: rotated });
    expect(run.status).toBe(1);
    expect(run.output).toContain('lockbox-secrets changed during the build');
    expect(run.output).not.toContain(rotated);
    expect(run.calls).not.toContain(' apply ');
    expect(box.secret()).toEqual({ ...live, LOCKBOX_SESSION_SECRET: rotated });
  });

  it('checks the stopped vault again after building and gives old cards time to migrate', () => {
    const box = sandbox();
    box.liveSecret(live);
    const run = box.deploy('prod', { ...stopped, STUB_CARD_METADATA_FORMAT: '' });
    expect(run.status).toBe(0);
    expect(run.calls).toContain('index . "lockbox/card-metadata-format"');
    expect(run.calls.lastIndexOf('get pods -n lockbox -l app=vault-api -o name')).toBeGreaterThan(
      run.calls.lastIndexOf('docker push'),
    );
    expect(run.applied).toContain('lockbox/card-metadata-format: "vault-v1"');
    expect(run.applied).toContain('failureThreshold: 721');
    expect(run.applied).toContain('progressDeadlineSeconds: 3665');
    expect(run.calls).toContain('rollout status deploy/vault-api --timeout=3725s');
  });

  it('keeps the migration deadline until a vault rollout has succeeded', () => {
    const box = sandbox();
    box.liveSecret(live);
    const retry = { ...RUNNING.transit, STUB_METADATA_MIGRATED: '' };
    const marker = 'annotate deployment/vault-api lockbox/card-metadata-migrated=vault-v1';
    const failed = box.deploy('prod', { ...retry, STUB_ROLLOUT_FAIL: 'vault-api' });
    expect(failed.status).toBe(1);
    expect(failed.calls).not.toContain(marker);

    const success = box.deploy('prod', retry);
    expect(success.status).toBe(0);
    expect(success.applied).toContain('failureThreshold: 721');
    expect(success.calls.indexOf(marker)).toBeGreaterThan(
      success.calls.indexOf('rollout status deploy/vault-api'),
    );
    const ordinary = box.deploy('prod', RUNNING.transit);
    expect(ordinary.status).toBe(0);
    expect(ordinary.applied).toContain('failureThreshold: 61');
    expect(ordinary.calls).not.toContain(marker);
  });

  it('uses the configured startup time for both Kubernetes and the deploy', () => {
    const box = sandbox();
    box.liveSecret(live);
    const run = box.deploy('prod', { ...RUNNING.transit, LOCKBOX_VAULT_STARTUP_SECONDS: '7200' });
    expect(run.status).toBe(0);
    expect(run.applied).toContain('failureThreshold: 1441');
    expect(run.applied).toContain('progressDeadlineSeconds: 7265');
    expect(run.calls).toContain('rollout status deploy/vault-api --timeout=7325s');
    expect(
      expectRefusal(live, { ...RUNNING.transit, LOCKBOX_VAULT_STARTUP_SECONDS: '1.5' }).output,
    ).toContain('LOCKBOX_VAULT_STARTUP_SECONDS');
  });

  it('marks the new token format on the pod template after a stopped upgrade', () => {
    const box = sandbox();
    box.liveSecret(live);

    const run = box.deploy('prod', { ...stopped, STUB_SESSION_FORMAT: '' });

    expect(run.status).toBe(0);
    expect(run.calls).toContain('index . "lockbox/session-format"');
    expect(run.applied).toContain('lockbox/session-format: "kid-v1"');
    expect(box.secret()).toMatchObject(live);
  });

  it('rotates a stopped vault, then rolls with the same signer through expiry of old sessions', () => {
    const box = sandbox();
    box.liveSecret(withoutSigner);

    const rotated = box.deploy('prod', { ...rotate, STUB_REPLICAS: '0' });
    expect(rotated.status).toBe(0);
    const current = box.secret().LOCKBOX_SESSION_SECRET;
    expect(current).toMatch(/^[0-9a-f]{64}$/);
    expect(current).not.toBe(previous);
    expect(box.secret()).toMatchObject({
      ...withoutSigner,
      LOCKBOX_SESSION_PREVIOUS_SECRET: previous,
    });

    const running = { ...RUNNING.transit, STUB_DRAIN_GET_FAIL: '1' };
    expect(box.deploy('prod', { ...rotate, ...running }).status).toBe(0);
    expect(box.secret().LOCKBOX_SESSION_SECRET).toBe(current);
    expect(box.deploy('prod', running).status).toBe(0);
    expect(box.secret().LOCKBOX_SESSION_SECRET).toBe(current);
    expect(box.secret()).not.toHaveProperty('LOCKBOX_SESSION_PREVIOUS_SECRET');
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
