import { afterEach, describe, expect, it } from 'vitest';
import { RUNNING, VALUES, changedNothing, cleanup, sandbox } from './deploy-sandbox.js';

// How scripts/deploy.sh and scripts/seed-tenant.sh call the tools they drive: the cluster a
// kubectl call goes to, the deadline and the interrupt of a command in the vault pod, and the
// image builds. Runs against the stand-ins of deploy-sandbox.ts.

afterEach(cleanup);

const sameDatabase = { DATABASE_URL: VALUES.prod.DATABASE_URL };
const retire = { ...RUNNING.transit, LOCKBOX_RETIRE_PREVIOUS_KEY: 'true' };
const SEED = JSON.stringify([
  {
    tenantId: '00000000-0000-4000-8000-000000000001',
    publicKey: `pk_test_${'a'.repeat(32)}`,
    secretKey: `sk_test_${'b'.repeat(32)}`,
    mode: 'test',
  },
]);
/** The kubectl calls of a run, each as kubectl itself was called. */
const kubectl = (calls: string) => calls.split('\n').filter((line) => line.startsWith('kubectl '));
const lines = (calls: string, pattern: RegExp) => calls.match(pattern) ?? [];

describe('the cluster a kubectl call goes to', { timeout: 120_000 }, () => {
  it('names the context of the operator in every kubectl call of a production deploy', () => {
    const box = sandbox();
    box.liveSecret({
      ...sameDatabase,
      LOCKBOX_KMS_SECRET: 'the-live-local-key',
      LOCKBOX_TRANSIT_K8S_ROLE: 'a-role-set-by-hand',
    });

    const cutover = box.deploy('prod', { ...RUNNING.local, LOCKBOX_SEED: SEED });
    const retired = box.deploy('prod', retire);

    for (const run of [cutover, retired]) {
      expect(run.status).toBe(0);
      const [asked, ...rest] = kubectl(run.calls);
      // The one call that asks kubectl which context it points at.
      expect(asked).toBe('kubectl config current-context');
      expect(rest.filter((line) => !line.startsWith('kubectl --context prod-cluster '))).toEqual(
        [],
      );
    }
    for (const call of [
      'get secret lockbox-secrets -n lockbox --ignore-not-found ',
      'get deploy vault-api ',
      'create namespace lockbox ',
      'apply -f -',
      'apply -k infra/k8s/overlays/prod',
      'get secret lockbox-secrets -n lockbox -o ',
      '-n lockbox patch secret lockbox-secrets ',
      '-n lockbox rollout status deploy/vault-api ',
      '-n lockbox rollout status deploy/hosted-fields ',
      'get pods -n lockbox ',
      'exec -n lockbox vault-api-live -- node dist/admin.js verify-keys',
      'exec -i -n lockbox vault-api-live -- node dist/seed.js',
      '-n lockbox port-forward pod/vault-api-live ',
    ]) {
      expect(cutover.calls).toContain(`\nkubectl --context prod-cluster ${call}`);
    }
    expect(retired.calls).toContain(
      '\nkubectl --context prod-cluster -n lockbox rollout status deploy/vault-api --timeout=60s\n',
    );
  });

  it('names the context in a local deploy when one is given, and none otherwise', () => {
    const box = sandbox();

    const named = box.deploy('local', {
      LOCKBOX_KUBE_CONTEXT: 'docker-desktop',
      STUB_CONTEXT: 'docker-desktop',
      LOCKBOX_SEED: SEED,
    });
    expect(named.status).toBe(0);
    const [asked, ...rest] = kubectl(named.calls);
    expect(asked).toBe('kubectl config current-context');
    expect(rest.length).toBeGreaterThan(8);
    expect(rest.filter((line) => !line.startsWith('kubectl --context docker-desktop '))).toEqual(
      [],
    );

    const unnamed = box.deploy('local', { LOCKBOX_SEED: SEED });
    expect(unnamed.status).toBe(0);
    expect(unnamed.calls).not.toContain('--context');
  });

  it('names the context when seed-tenant.sh runs by itself with one given', () => {
    const named = sandbox().seed(SEED, { LOCKBOX_KUBE_CONTEXT: 'prod-cluster' });
    expect(named.status).toBe(0);
    expect(kubectl(named.calls)).toEqual([
      expect.stringMatching(/^kubectl --context prod-cluster get pods -n lockbox /),
      'kubectl --context prod-cluster exec -i -n lockbox vault-api-live -- node dist/seed.js',
    ]);
    expect(named.execStdin).toBe(SEED);

    const unnamed = sandbox().seed(SEED);
    expect(unnamed.status).toBe(0);
    expect(unnamed.calls).not.toContain('--context');
  });
});

describe('a command in the vault pod and the terminal', { timeout: 120_000 }, () => {
  const probe = 'timeout --foreground -k 10 600 true';

  it('keeps the command in the foreground, where an interrupt at the terminal reaches it', () => {
    const box = sandbox();
    box.liveSecret({ ...sameDatabase, LOCKBOX_KMS_PREVIOUS_SECRET: 'the-old-key' });

    const run = box.deploy('prod', { ...retire, LOCKBOX_SEED: SEED });

    expect(run.status).toBe(0);
    const pod = '-n lockbox vault-api-live -- node';
    expect(lines(run.calls, /^timeout .* kubectl .*$/gm)).toEqual([
      `timeout --foreground -k 10 600 kubectl --context prod-cluster exec -i ${pod} dist/admin.js verify-keys-for-retirement`,
      `timeout --foreground -k 10 600 kubectl --context prod-cluster exec ${pod} dist/admin.js verify-keys`,
      `timeout --foreground -k 10 600 kubectl --context prod-cluster exec -i ${pod} dist/seed.js`,
    ]);
    expect(run.execStdin).toBe(SEED);
    // Each script tries the tool once, not before every command.
    expect(lines(run.calls, /^timeout .* true$/gm)).toEqual([probe, probe]);

    const alone = sandbox().seed(SEED);
    expect(alone.status).toBe(0);
    expect(lines(alone.calls, /^timeout .*$/gm)).toEqual([
      probe,
      `timeout --foreground -k 10 600 kubectl exec -i ${pod} dist/seed.js`,
    ]);
  });

  it('keeps the deadline with a timeout tool that does not take --foreground', () => {
    const plain = { STUB_TIMEOUT_PLAIN: '1' };
    const stuck = { ...plain, STUB_EXEC_HANG: '1', LOCKBOX_EXEC_TIMEOUT: '1' };
    const box = sandbox();
    box.liveSecret({ ...sameDatabase, LOCKBOX_KMS_SECRET: 'the-live-local-key' });

    const run = box.deploy('prod', { ...RUNNING.local, ...plain, LOCKBOX_SEED: SEED });
    expect(run.status).toBe(0);
    const pod = '-n lockbox vault-api-live -- node';
    expect(lines(run.calls, /^timeout .* kubectl .*$/gm)).toEqual([
      `timeout -k 10 600 kubectl --context prod-cluster exec ${pod} dist/admin.js verify-keys`,
      `timeout -k 10 600 kubectl --context prod-cluster exec -i ${pod} dist/seed.js`,
    ]);
    expect(run.execStdin).toBe(SEED);
    // The option is tried first, once by each script.
    expect(lines(run.calls, /^timeout .* true$/gm)).toEqual([
      probe,
      'timeout -k 10 600 true',
      probe,
      'timeout -k 10 600 true',
    ]);

    const checked = box.deploy('prod', { ...RUNNING.local, ...stuck });
    expect(checked.status).toBe(1);
    expect(checked.calls).toMatch(/^timeout -k 10 1 kubectl .* verify-keys$/m);
    expect(checked.output).toContain('did not finish within 1 seconds (LOCKBOX_EXEC_TIMEOUT)');
    expect(checked.calls).not.toContain('port-forward');

    const seeded = sandbox().seed(SEED, stuck);
    expect(seeded.status).toBe(124);
    expect(seeded.calls).toMatch(/^timeout -k 10 1 kubectl exec -i .* dist\/seed\.js$/m);
    expect(seeded.output).toContain('did not finish within 1 seconds (LOCKBOX_EXEC_TIMEOUT)');
    expect(seeded.execStdin).toBe(SEED);
  });

  it('ends at an interrupt during the check of the stored cards after the rollout', async () => {
    for (const tool of [{}, { STUB_NO_TIMEOUT: '1' }]) {
      const box = sandbox();
      box.liveSecret({ ...sameDatabase, LOCKBOX_KMS_SECRET: 'the-live-local-key' });

      const run = await box.interrupted('prod', { ...RUNNING.local, ...tool });

      expect({ tool, ended: run.status !== 0 }).toEqual({ tool, ended: true });
      expect(run.calls).toContain('node dist/admin.js verify-keys');
      expect(run.calls).not.toContain('port-forward');
      expect(run.output).not.toContain('Lockbox vault deployed');
    }
  });

  it('ends at an interrupt during the check before a key is retired, with nothing changed', async () => {
    const box = sandbox();
    const held = {
      ...sameDatabase,
      LOCKBOX_KMS_PREVIOUS_SECRET: 'the-old-key',
      LOCKBOX_KMS_PREVIOUS_KEY_ID: 'local-dev',
    };
    box.liveSecret(held);

    const run = await box.interrupted('prod', retire);

    expect(run.status).not.toBe(0);
    expect(run.calls).toContain('node dist/admin.js verify-keys');
    expect(changedNothing(run.calls)).toBe(true);
    expect(box.secret()).toEqual(held);
  });

  it('ends at an interrupt during the seeding, and reports no finished deploy', async () => {
    const run = await sandbox().interrupted('local', { LOCKBOX_SEED: SEED });

    expect(run.status).not.toBe(0);
    expect(run.calls).toContain('node dist/seed.js');
    expect(run.calls).not.toContain('port-forward');
    expect(run.output).not.toContain('Lockbox vault deployed');
  });
});

describe('the image builds', { timeout: 120_000 }, () => {
  const builds = (calls: string) => lines(calls, /^docker build .*$/gm);

  it('build the production images without the layers of an earlier build', () => {
    const run = sandbox().deploy('prod');

    expect(run.status).toBe(0);
    expect(builds(run.calls)).toHaveLength(2);
    for (const build of builds(run.calls)) {
      expect(build).toMatch(/^docker build --no-cache --platform linux\/amd64 /);
      // The base images are pinned by digest, so there is no newer one to ask the registry for.
      expect(build).not.toContain('--pull');
    }
  });

  it('keep the cache for a local deploy', () => {
    const run = sandbox().deploy('local');

    expect(run.status).toBe(0);
    expect(builds(run.calls)).toHaveLength(2);
    for (const build of builds(run.calls)) expect(build).not.toContain('--no-cache');
  });
});
