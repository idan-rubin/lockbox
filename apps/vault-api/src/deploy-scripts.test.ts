import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FIELDS_DIGEST,
  REPO_ROOT,
  RUNNING,
  VALUES,
  VAULT_DIGEST,
  type Values,
  appliedHash,
  appliedSecret,
  b64,
  changedNothing,
  cleanup,
  liveVault,
  sandbox,
} from './deploy-sandbox.js';

// Runs scripts/deploy.sh against the stand-ins of deploy-sandbox.ts.

afterEach(cleanup);

describe('deploy.sh', { timeout: 60_000 }, () => {
  it('pins both images by the digest of what was pushed', () => {
    const run = sandbox().deploy('local');
    expect(run.status).toBe(0);
    expect(run.applied).toContain(
      `# pinned edit set image lockbox/vault-api=acme/lockbox-vault-api@${VAULT_DIGEST} ` +
        `lockbox/hosted-fields=acme/lockbox-hosted-fields@${FIELDS_DIGEST}`,
    );
  });

  it('pins images whose registry is written with a Docker Hub host', () => {
    for (const host of ['docker.io', 'index.docker.io']) {
      const run = sandbox().deploy('local', { REGISTRY: `${host}/acme` });
      expect(run.status).toBe(0);
      expect(run.applied).toContain(
        `lockbox/vault-api=${host}/acme/lockbox-vault-api@${VAULT_DIGEST} `,
      );
    }
  });

  it('keeps an uncommitted overlay edit when the deploy fails', () => {
    const box = sandbox();
    appendFileSync(box.overlay('local'), '# a local note\n');
    const edited = readFileSync(box.overlay('local'), 'utf8');

    const run = box.deploy('local', { STUB_KUSTOMIZE_FAIL: '1' });

    expect(run.status).not.toBe(0);
    expect(readFileSync(box.overlay('local'), 'utf8')).toBe(edited);
    expect(readFileSync(box.hashPatch('local'), 'utf8')).toContain('lockbox/config-hash: unset');
  });

  it('puts both overlay files back when the workloads cannot be applied', () => {
    const box = sandbox();
    appendFileSync(box.overlay('local'), '# a local note\n');
    const edited = readFileSync(box.overlay('local'), 'utf8');
    const hashPatch = readFileSync(box.hashPatch('local'), 'utf8');

    const run = box.deploy('local', { STUB_APPLY_K_FAIL: '1' });

    expect(run.status).not.toBe(0);
    // Both files held the deploy's edits when the apply failed.
    expect(run.applied).toContain('# pinned edit set image');
    expect(appliedHash(run.applied)).toBeDefined();
    expect(readFileSync(box.overlay('local'), 'utf8')).toBe(edited);
    expect(readFileSync(box.hashPatch('local'), 'utf8')).toBe(hashPatch);
    expect(box.leftovers()).toEqual([]);
  });

  it('keeps an uncommitted overlay edit after a deploy and drops the digest pin', () => {
    const box = sandbox();
    appendFileSync(box.overlay('local'), '# a local note\n');
    const edited = readFileSync(box.overlay('local'), 'utf8');

    const run = box.deploy('local');

    expect(run.status).toBe(0);
    expect(run.applied).toContain('# pinned edit set image');
    expect(readFileSync(box.overlay('local'), 'utf8')).toBe(edited);
    expect(readFileSync(box.hashPatch('local'), 'utf8')).toContain('lockbox/config-hash: unset');
    expect(box.leftovers()).toEqual([]);
  });

  it('leaves no temporary file and no emptied overlay file when a backup copy fails', () => {
    for (const missing of ['overlay', 'hashPatch'] as const) {
      const box = sandbox();
      const kept = missing === 'overlay' ? box.hashPatch('local') : box.overlay('local');
      const before = readFileSync(kept, 'utf8');
      rmSync(box[missing]('local'));

      const run = box.deploy('local');

      expect(run.status).not.toBe(0);
      expect(run.calls).not.toContain('apply -k');
      expect(box.leftovers()).toEqual([]);
      expect(readFileSync(kept, 'utf8')).toBe(before);
      expect(existsSync(box[missing]('local'))).toBe(false);
    }
  });

  it('pushes both images before it changes anything in the cluster', () => {
    const run = sandbox().deploy('prod');
    expect(run.status).toBe(0);
    expect(run.calls.indexOf('kubectl --context prod-cluster apply')).toBeGreaterThan(
      run.calls.lastIndexOf('docker push'),
    );
  });

  it('deploys production from a committed revision only', () => {
    const edited = sandbox();
    appendFileSync(edited.overlay('prod'), '# a local note\n');
    const untracked = sandbox();
    writeFileSync(join(untracked.repo, 'scripts', 'a-new-file.sh'), '# not committed\n');

    for (const box of [edited, untracked]) {
      const run = box.deploy('prod');
      expect(run.status).not.toBe(0);
      expect(run.output).toContain('uncommitted changes');
      expect(run.calls).toBe('');
      expect(box.deploy('local').status).toBe(0);
    }
  });

  it('restarts the vault when a setting changes and not when none does', () => {
    const box = sandbox();
    box.liveSecret({
      LOCKBOX_SESSION_SECRET: 'a-live-session-secret-of-the-cluster',
      LOCKBOX_KMS_SECRET: 'a-live-local-key-of-the-local-cluster',
    });
    const configHash = (extra: Values = {}) => {
      const { status, applied } = box.deploy('local', extra);
      expect(status).toBe(0);
      return appliedHash(applied);
    };

    const first = configHash();
    expect(first).toBeDefined();
    expect(configHash()).toBe(first);
    expect(configHash({ ALLOWED_ORIGINS: 'https://other.example.test' })).not.toBe(first);
  });

  it('rolls the vault out once, with the new image and the new settings together', () => {
    for (const env of ['local', 'prod'] as const) {
      const box = sandbox();
      expect(readFileSync(box.overlay(env), 'utf8')).toContain('  - path: config-hash.yaml');
      const run = box.deploy(env);
      expect(run.status).toBe(0);
      expect(run.calls).not.toMatch(/patch deploy|rollout restart/);
      const rollout = run.applied.slice(run.applied.indexOf('# apply -k'));
      expect(rollout).toContain(`lockbox/vault-api=acme/lockbox-vault-api@${VAULT_DIGEST}`);
      expect(rollout).toMatch(/lockbox\/config-hash: "[0-9a-f]{16}"/);
    }
  });

  it('says where to look when the new vault does not become ready', () => {
    const box = sandbox();
    const hashPatch = readFileSync(box.hashPatch('prod'), 'utf8');

    const run = box.deploy('prod', { STUB_ROLLOUT_FAIL: 'vault-api' });

    expect(run.status).not.toBe(0);
    expect(run.calls).not.toContain('rollout status deploy/hosted-fields');
    expect(run.output).toContain('the new vault did not become ready');
    expect(run.output).toContain('Check the available replicas');
    expect(run.output).toContain('kubectl -n lockbox logs');
    expect(run.calls).not.toMatch(/ exec |port-forward/);
    expect(readFileSync(box.hashPatch('prod'), 'utf8')).toBe(hashPatch);
  });

  it('runs its commands in a running vault pod that is not shutting down', () => {
    const seed = JSON.stringify([{ tenantId: 't', publicKey: 'pk_test_seed', secretKey: 'sk' }]);
    const box = sandbox();
    box.liveSecret({ DATABASE_URL: VALUES.prod.DATABASE_URL, LOCKBOX_KMS_SECRET: 'a-live-key' });

    const run = box.deploy('prod', { ...RUNNING.local, LOCKBOX_SEED: seed });

    expect(run.status).toBe(0);
    expect(run.calls).toMatch(/get pods -n lockbox -l app=vault-api .*deletionTimestamp/);
    expect(run.calls).toContain('exec -n lockbox vault-api-live -- node dist/admin.js verify-keys');
    expect(run.calls).toContain('exec -i -n lockbox vault-api-live -- node dist/seed.js');
    expect(run.calls).not.toContain('deploy/vault-api -- node');
    expect(run.calls).not.toMatch(/vault-api-(pending|terminating)/);
  });

  it('checks readiness on a pod of this release, and gives each try a time limit', () => {
    const run = sandbox().deploy('local');

    expect(run.status).toBe(0);
    expect(run.calls).toContain('kubectl -n lockbox port-forward pod/vault-api-live 18080:8080');
    expect(run.calls).not.toContain('svc/vault-api');
    expect(run.calls).toMatch(/^curl .*--max-time 5 .*http:\/\/localhost:18080\/readyz$/m);
  });

  it('stops when no vault pod is running to check the stored cards', () => {
    const box = sandbox();
    box.liveSecret({ DATABASE_URL: VALUES.prod.DATABASE_URL, LOCKBOX_KMS_SECRET: 'a-live-key' });

    const run = box.deploy('prod', { ...RUNNING.local, STUB_PODS: '' });

    expect(run.status).not.toBe(0);
    expect(run.output).toContain('no running vault-api pod');
    expect(run.calls).not.toContain('node dist/admin.js');
  });

  it('seeds tenants through the running vault and keeps keys out of arguments', () => {
    const secretKey = 'sk_test_a-seed-key-that-must-stay-private';
    const seed = JSON.stringify([{ tenantId: 't', publicKey: 'pk_test_seed', secretKey }]);

    const run = sandbox().deploy('local', { LOCKBOX_SEED: seed });

    expect(run.status).toBe(0);
    expect(run.calls).toContain('exec -i -n lockbox vault-api-live -- node dist/seed.js');
    expect(run.execStdin).toBe(seed);
    expect(run.calls).not.toContain(secretKey);
    expect(run.applied).not.toContain(secretKey);
  });
});

describe('deploy.sh reading the cluster', { timeout: 60_000 }, () => {
  const sameDatabase = { DATABASE_URL: VALUES.prod.DATABASE_URL };
  const previousKey = {
    LOCKBOX_KMS_PREVIOUS_SECRET: 'the-old-key',
    LOCKBOX_KMS_PREVIOUS_KEY_ID: 'local-dev',
  };

  it('stops before it changes anything when lockbox-secrets cannot be read', () => {
    const box = sandbox();
    const held = { ...sameDatabase, ...previousKey };
    box.liveSecret(held);

    for (const env of ['local', 'prod'] as const) {
      const run = box.deploy(env, { ...RUNNING.transit, STUB_GET_SECRET_FAIL: '1' });
      expect(run.status).not.toBe(0);
      expect(run.output).toContain('cannot reach the cluster');
      expect(changedNothing(run.calls)).toBe(true);
    }
    expect(box.secret()).toEqual(held);
  });

  it('stops before it changes anything when the vault Deployment cannot be read', () => {
    const box = sandbox();
    const held = { ...sameDatabase, LOCKBOX_KMS_SECRET: 'the-live-local-key' };
    box.liveSecret(held);

    for (const env of ['local', 'prod'] as const) {
      const run = box.deploy(env, { ...RUNNING.local, STUB_GET_DEPLOY_FAIL: '1' });
      expect(run.status).not.toBe(0);
      expect(run.output).toContain('cannot reach the cluster');
      expect(changedNothing(run.calls)).toBe(true);
    }
    expect(box.secret()).toEqual(held);
  });

  it('stops when a value of lockbox-secrets does not decode', () => {
    const box = sandbox();
    box.liveSecret({ ...sameDatabase, ...previousKey });

    const run = box.deploy('prod', { ...RUNNING.transit, STUB_DECODE_FAIL: '1' });

    expect(run.status).not.toBe(0);
    expect(run.output).toContain('could not decode DATABASE_URL of lockbox-secrets');
    expect(changedNothing(run.calls)).toBe(true);
  });

  it('stops when kubectl prints something other than the keys of lockbox-secrets', () => {
    for (const lines of ['DATABASE_URL=<no value>\n', 'DATABASE_URL=abc\n', 'a warning\n']) {
      const run = sandbox().deploy('prod', { ...RUNNING.transit, STUB_SECRET_LINES: lines });
      expect(run.status).not.toBe(0);
      expect(run.output).toContain('lockbox-secrets');
      expect(changedNothing(run.calls)).toBe(true);
    }
  });

  it('reads the cluster before it builds, and takes what is not there as absent', () => {
    const run = sandbox().deploy('local');

    expect(run.status).toBe(0);
    expect(run.calls).toMatch(/^kubectl get secret lockbox-secrets .*--ignore-not-found /m);
    expect(run.calls).toMatch(/^kubectl get deploy vault-api .*--ignore-not-found /m);
    // Once each: a second read could fail where the first did not.
    expect(run.calls.match(/^kubectl get (secret|deploy) /gm)).toHaveLength(2);
    expect(run.calls.indexOf('get deploy')).toBeLessThan(run.calls.indexOf('docker build'));
  });

  it('carries the key of a vault whose Deployment is gone', () => {
    const box = sandbox();
    box.liveSecret({
      ...sameDatabase,
      LOCKBOX_KMS_SECRET: 'the-live-local-key',
      LOCKBOX_KMS_KEY_ID: 'legacy',
    });

    const run = box.deploy('prod');

    expect(run.status).toBe(0);
    expect(appliedSecret(run.applied)).toMatchObject({
      LOCKBOX_KMS_PREVIOUS_SECRET: b64('the-live-local-key'),
      LOCKBOX_KMS_PREVIOUS_KEY_ID: b64('legacy'),
      LOCKBOX_KMS_SECRET: b64('the-live-local-key'),
      LOCKBOX_KMS_KEY_ID: b64('legacy'),
    });
  });

  it('takes the KMS of the running vault from its Deployment, the secret, then the default', () => {
    // No copy of a local key anywhere: refused only when the running vault uses one.
    const deploy = (held: Record<string, string>, running: Values) => {
      const box = sandbox();
      box.liveSecret({ ...liveVault(), ...held });
      return box.deploy('prod', running);
    };
    const unset = { STUB_LIVE_KMS: '', STUB_LIVE_PROVIDER: '' };

    for (const refused of [
      deploy({}, unset),
      deploy({ LOCKBOX_KMS: 'local', LOCKBOX_VAULT_PROVIDER: 'envelope' }, unset),
      deploy({ LOCKBOX_KMS: 'transit' }, RUNNING.local),
    ]) {
      expect(refused.status).not.toBe(0);
      expect(refused.output).toContain('LOCKBOX_KMS_PREVIOUS_SECRET');
    }
    for (const accepted of [
      deploy({ LOCKBOX_KMS: 'transit' }, unset),
      deploy({ LOCKBOX_KMS: 'local' }, RUNNING.transit),
    ]) {
      expect(accepted.status).toBe(0);
    }
  });
});

describe('deploy.sh lockbox-secrets', { timeout: 60_000 }, () => {
  const sameDatabase = { DATABASE_URL: VALUES.prod.DATABASE_URL };

  it('carries a key that ends in a newline byte for byte', () => {
    const box = sandbox();
    const carried = {
      LOCKBOX_KMS_SECRET: 'the-live-local-key\n',
      LOCKBOX_KMS_KEY_ID: 'legacy\n',
      LOCKBOX_SESSION_SECRET: 'a-live-session-secret-of-the-cluster\n\n',
    };
    box.liveSecret({ ...sameDatabase, REDIS_URL: VALUES.prod.REDIS_URL, ...carried });

    const cutover = box.deploy('prod', RUNNING.local);

    expect(cutover.status).toBe(0);
    expect(appliedSecret(cutover.applied)).toMatchObject({
      LOCKBOX_KMS_PREVIOUS_SECRET: b64(carried.LOCKBOX_KMS_SECRET),
      LOCKBOX_KMS_PREVIOUS_KEY_ID: b64(carried.LOCKBOX_KMS_KEY_ID),
      LOCKBOX_KMS_SECRET: b64(carried.LOCKBOX_KMS_SECRET),
      LOCKBOX_KMS_KEY_ID: b64(carried.LOCKBOX_KMS_KEY_ID),
      LOCKBOX_SESSION_SECRET: b64(carried.LOCKBOX_SESSION_SECRET),
    });

    const later = box.deploy('prod', RUNNING.transit);
    expect(later.status).toBe(0);
    expect(box.secret()).toMatchObject({
      ...carried,
      LOCKBOX_KMS_PREVIOUS_SECRET: carried.LOCKBOX_KMS_SECRET,
      LOCKBOX_KMS_PREVIOUS_KEY_ID: carried.LOCKBOX_KMS_KEY_ID,
    });
  });

  it('keeps every secret out of the arguments of kubectl and docker', () => {
    const databaseUrl =
      'postgresql://vault:a-database-password@db.example.test:5432/lockbox?sslmode=verify-full';
    const held = {
      DATABASE_URL: databaseUrl,
      LOCKBOX_SESSION_SECRET: 'a-live-session-secret-of-the-cluster',
      LOCKBOX_KMS_SECRET: 'the-live-local-key',
    };
    const given = {
      DATABASE_URL: databaseUrl,
      REDIS_URL: 'rediss://:a-redis-password@cache.example.test:6379',
      LOCKBOX_TRANSIT_TOKEN: 'a-transit-token-that-must-stay-private',
    };
    const box = sandbox();
    box.liveSecret({ ...held, REDIS_URL: given.REDIS_URL });

    const runs = [
      box.deploy('prod', { ...RUNNING.local, ...given }),
      box.deploy('prod', { ...RUNNING.transit, ...given, LOCKBOX_RETIRE_PREVIOUS_KEY: 'true' }),
      box.deploy('prod', {
        ...RUNNING.transit,
        ...given,
        LOCKBOX_KMS_PREVIOUS_SECRET: 'a-key-the-operator-passes',
      }),
      box.deploy('local', given),
    ];

    // The last deploy generated a local key; the session secret is the one the cluster held.
    const { LOCKBOX_KMS_SECRET: generated = '' } = box.secret();
    expect(generated).toMatch(/^[0-9a-f]{64}$/);
    const secrets = [
      ...Object.values(held),
      ...Object.values(given),
      'a-key-the-operator-passes',
      generated,
    ];
    expect(appliedSecret(runs[0]?.applied ?? '')).toMatchObject({
      DATABASE_URL: b64(databaseUrl),
      LOCKBOX_TRANSIT_TOKEN: b64(given.LOCKBOX_TRANSIT_TOKEN),
      LOCKBOX_SESSION_SECRET: b64(held.LOCKBOX_SESSION_SECRET),
      LOCKBOX_KMS_PREVIOUS_SECRET: b64(held.LOCKBOX_KMS_SECRET),
    });
    for (const run of runs) {
      expect(run.status).toBe(0);
      for (const secret of secrets) {
        expect(run.calls).not.toContain(secret);
        expect(run.calls).not.toContain(b64(secret));
        expect(run.output).not.toContain(secret);
        expect(run.output).not.toContain(b64(secret));
      }
    }
  });

  it('keeps the keys of lockbox-secrets that it does not manage', () => {
    const unmanaged = {
      POSTGRES_PASSWORD: 'an-in-cluster-database-password',
      LOCKBOX_CVV_TTL_MINUTES: '15',
    };
    for (const env of ['local', 'prod'] as const) {
      const box = sandbox();
      box.liveSecret({ ...liveVault(env), ...unmanaged });

      const run = box.deploy(env, RUNNING.transit);

      expect(run.status).toBe(0);
      expect(appliedSecret(run.applied)).toMatchObject({
        POSTGRES_PASSWORD: b64(unmanaged.POSTGRES_PASSWORD),
        LOCKBOX_CVV_TTL_MINUTES: b64(unmanaged.LOCKBOX_CVV_TTL_MINUTES),
      });
      expect(box.secret()).toMatchObject(unmanaged);
      expect(run.output).toContain('does not manage: LOCKBOX_CVV_TTL_MINUTES POSTGRES_PASSWORD\n');
      expect(run.output).not.toContain(unmanaged.POSTGRES_PASSWORD);
    }
  });

  it('drops a setting the operator no longer sets', () => {
    const box = sandbox();

    expect(box.deploy('local', { LOCKBOX_TRUST_PROXY: '10.42.0.7/32' }).status).toBe(0);
    expect(box.secret()).toMatchObject({ LOCKBOX_TRUST_PROXY: '10.42.0.7/32' });

    const run = box.deploy('local');
    expect(run.status).toBe(0);
    expect(Object.keys(box.secret())).not.toContain('LOCKBOX_TRUST_PROXY');
    expect(run.output).not.toContain('does not manage');
  });

  it('generates the secrets a first deploy needs and keeps them afterwards', () => {
    const box = sandbox();

    expect(box.deploy('local').status).toBe(0);
    const first = box.secret();
    expect(first).toMatchObject({
      DATABASE_URL: VALUES.local.DATABASE_URL,
      LOCKBOX_KMS_KEY_ID: 'local-dev',
      LOCKBOX_IFRAME_ORIGIN: 'https://fields.example.test',
    });
    expect(first.LOCKBOX_SESSION_SECRET).toMatch(/^[0-9a-f]{64}$/);
    expect(first.LOCKBOX_KMS_SECRET).toMatch(/^[0-9a-f]{64}$/);
    expect(first.LOCKBOX_KMS_SECRET).not.toBe(first.LOCKBOX_SESSION_SECRET);

    expect(box.deploy('local').status).toBe(0);
    expect(box.secret()).toEqual(first);
  });

  it('restarts the vault when any key of lockbox-secrets is added, changed or dropped', () => {
    const box = sandbox();
    box.liveSecret({
      ...sameDatabase,
      REDIS_URL: VALUES.prod.REDIS_URL,
      LOCKBOX_SESSION_SECRET: 'a-live-session-secret-of-the-cluster',
      LOCKBOX_KMS_PREVIOUS_SECRET: 'the-old-key',
      LOCKBOX_KMS_PREVIOUS_KEY_ID: 'local-dev',
    });
    const configHash = (extra: Values = {}) => {
      const { status, applied } = box.deploy('prod', { ...RUNNING.transit, ...extra });
      expect(status).toBe(0);
      return appliedHash(applied);
    };

    const first = configHash();
    expect(first).toBeDefined();
    expect(configHash()).toBe(first);

    const token = { LOCKBOX_TRANSIT_TOKEN: 'another-transit-token' };
    const changed = configHash(token);
    expect(changed).not.toBe(first);

    box.liveSecret({ POSTGRES_PASSWORD: 'a-key-added-by-hand' });
    const added = configHash(token);
    expect(added).not.toBe(changed);

    const retired = configHash({ ...token, LOCKBOX_RETIRE_PREVIOUS_KEY: 'true' });
    expect(retired).not.toBe(added);
    expect(configHash(token)).toBe(retired);
  });
});

describe('deploy.sh prod over a running vault', { timeout: 60_000 }, () => {
  const sameDatabase = liveVault();
  const retire = { ...RUNNING.transit, LOCKBOX_RETIRE_PREVIOUS_KEY: 'true' };
  const RETIRED_KEYS = [
    'LOCKBOX_KMS_PREVIOUS_SECRET',
    'LOCKBOX_KMS_PREVIOUS_KEY_ID',
    'LOCKBOX_KMS_SECRET',
    'LOCKBOX_KMS_KEY_ID',
  ];

  it('carries the local key of the running vault forward as the previous key', () => {
    const box = sandbox();
    box.liveSecret({ ...sameDatabase, LOCKBOX_KMS_SECRET: 'the-live-local-key' });

    const run = box.deploy('prod', RUNNING.local);

    expect(run.status).toBe(0);
    expect(appliedSecret(run.applied)).toMatchObject({
      LOCKBOX_KMS_PREVIOUS_SECRET: b64('the-live-local-key'),
      LOCKBOX_KMS_PREVIOUS_KEY_ID: b64('local-dev'),
    });
    const verified = run.calls.indexOf('vault-api-live -- node dist/admin.js verify-keys');
    expect(verified).toBeGreaterThan(run.calls.indexOf('rollout status deploy/vault-api'));
  });

  it('keeps the local key under its own name until it is retired', () => {
    const box = sandbox();
    const key = { LOCKBOX_KMS_SECRET: 'the-live-local-key', LOCKBOX_KMS_KEY_ID: 'legacy' };
    box.liveSecret({ ...sameDatabase, ...key });

    const cutover = box.deploy('prod', RUNNING.local);
    expect(cutover.status).toBe(0);
    expect(appliedSecret(cutover.applied)).toMatchObject({
      LOCKBOX_KMS_SECRET: b64('the-live-local-key'),
      LOCKBOX_KMS_KEY_ID: b64('legacy'),
      LOCKBOX_KMS_PREVIOUS_KEY_ID: b64('legacy'),
    });

    const later = box.deploy('prod', RUNNING.transit);
    expect(later.status).toBe(0);
    expect(box.secret()).toMatchObject({
      ...key,
      LOCKBOX_KMS_PREVIOUS_SECRET: 'the-live-local-key',
      LOCKBOX_KMS_PREVIOUS_KEY_ID: 'legacy',
    });

    // Every copy went out with an apply, so the apply of the retire drops them all.
    const retired = box.deploy('prod', retire);
    expect(retired.status).toBe(0);
    expect(retired.applied).not.toContain(b64('the-live-local-key'));
    expect(retired.calls).not.toContain('patch secret');
    for (const name of RETIRED_KEYS) expect(Object.keys(box.secret())).not.toContain(name);
    expect(box.secret()).toMatchObject(sameDatabase);
  });

  it('changes nothing when the key that wrapped the stored cards cannot be found', () => {
    const box = sandbox();
    box.liveSecret(sameDatabase);

    const run = box.deploy('prod', RUNNING.local);

    expect(run.status).not.toBe(0);
    expect(run.output).toContain('LOCKBOX_KMS_PREVIOUS_SECRET');
    expect(run.output).toContain('LOCKBOX_NO_PREVIOUS_KEY=true');
    expect(changedNothing(run.calls)).toBe(true);
  });

  it('deploys without the previous key once the operator confirms that no copy exists', () => {
    const box = sandbox();
    box.liveSecret(sameDatabase);

    const run = box.deploy('prod', { ...RUNNING.local, LOCKBOX_NO_PREVIOUS_KEY: 'true' });

    expect(run.status).toBe(0);
    for (const name of RETIRED_KEYS) expect(Object.keys(box.secret())).not.toContain(name);
  });

  it('still carries a key that is there when the operator says that no copy exists', () => {
    const box = sandbox();
    box.liveSecret({ ...sameDatabase, LOCKBOX_KMS_SECRET: 'the-live-local-key' });

    const run = box.deploy('prod', { ...RUNNING.local, LOCKBOX_NO_PREVIOUS_KEY: 'true' });

    expect(run.status).toBe(0);
    expect(box.secret()).toMatchObject({
      LOCKBOX_KMS_SECRET: 'the-live-local-key',
      LOCKBOX_KMS_PREVIOUS_SECRET: 'the-live-local-key',
    });
  });

  it('takes the previous key the operator gives over the one the cluster holds', () => {
    const held = {
      ...sameDatabase,
      LOCKBOX_KMS_PREVIOUS_SECRET: 'the-key-in-the-cluster',
      LOCKBOX_KMS_PREVIOUS_KEY_ID: 'cluster-id',
    };
    const deploy = (given: Values) => {
      const box = sandbox();
      box.liveSecret(held);
      const run = box.deploy('prod', { ...RUNNING.transit, ...given });
      expect(run.status).toBe(0);
      return box.secret();
    };

    expect(
      deploy({
        LOCKBOX_KMS_PREVIOUS_SECRET: 'the-key-the-operator-gives',
        LOCKBOX_KMS_PREVIOUS_KEY_ID: 'operator-id',
      }),
    ).toMatchObject({
      LOCKBOX_KMS_PREVIOUS_SECRET: 'the-key-the-operator-gives',
      LOCKBOX_KMS_PREVIOUS_KEY_ID: 'operator-id',
    });
    // A key given without its id is not the one the cluster's id names.
    expect(deploy({ LOCKBOX_KMS_PREVIOUS_SECRET: 'the-key-the-operator-gives' })).toMatchObject({
      LOCKBOX_KMS_PREVIOUS_SECRET: 'the-key-the-operator-gives',
      LOCKBOX_KMS_PREVIOUS_KEY_ID: 'local-dev',
    });
    expect(deploy({ LOCKBOX_KMS_PREVIOUS_KEY_ID: 'operator-id' })).toMatchObject({
      LOCKBOX_KMS_PREVIOUS_SECRET: 'the-key-in-the-cluster',
      LOCKBOX_KMS_PREVIOUS_KEY_ID: 'operator-id',
    });
    expect(deploy({})).toMatchObject(held);
  });

  it('changes nothing when the database address differs until the move is confirmed', () => {
    const box = sandbox();
    box.liveSecret({
      ...sameDatabase,
      DATABASE_URL: 'postgresql://lockbox:pw@vault-postgres:5432/lockbox',
    });

    const refused = box.deploy('prod', RUNNING.transit);
    expect(refused.status).not.toBe(0);
    expect(refused.output).toContain('LOCKBOX_DATABASE_MOVED');
    expect(changedNothing(refused.calls)).toBe(true);

    const confirmed = box.deploy('prod', {
      ...RUNNING.transit,
      STUB_REPLICAS: '0',
      LOCKBOX_DATABASE_MOVED: 'true',
    });
    expect(confirmed.status).toBe(0);
    const verified = confirmed.calls.indexOf('vault-api-live -- node dist/admin.js verify-keys');
    expect(verified).toBeGreaterThan(confirmed.calls.indexOf('rollout status deploy/vault-api'));
  });

  it('stops when a stored card does not decrypt after the rollout', () => {
    const box = sandbox();
    box.liveSecret({
      ...sameDatabase,
      DATABASE_URL: 'postgresql://lockbox:pw@vault-postgres:5432/lockbox',
    });

    const run = box.deploy('prod', {
      ...RUNNING.transit,
      STUB_REPLICAS: '0',
      LOCKBOX_DATABASE_MOVED: 'true',
      STUB_VERIFY_FAIL: '1',
    });

    expect(run.status).not.toBe(0);
    expect(run.output).toContain('verify-keys failed');
    expect(run.calls).not.toContain('port-forward');
  });

  it('retires the previous key only once no stored card depends on it', () => {
    const box = sandbox();
    const previousKey = {
      LOCKBOX_KMS_PREVIOUS_SECRET: 'the-old-key',
      LOCKBOX_KMS_PREVIOUS_KEY_ID: 'local-dev',
    };
    box.liveSecret({ ...sameDatabase, ...previousKey });
    const report = { command: 'verify-keys', total: 2, current: 0, previous: 2 };

    const kept = box.deploy('prod', RUNNING.transit);
    expect(kept.status).toBe(0);
    expect(box.secret()).toMatchObject(previousKey);

    box.verifyReport({ ...report, unknown: 0, unreadable: 0 });
    const refused = box.deploy('prod', retire);
    expect(refused.status).not.toBe(0);
    expect(changedNothing(refused.calls)).toBe(true);
    expect(box.secret()).toMatchObject(previousKey);

    box.verifyReport({ ...report, current: 2, previous: 0, unknown: 0, unreadable: 0 });
    const retired = box.deploy('prod', retire);
    expect(retired.status).toBe(0);
    expect(Object.keys(appliedSecret(retired.applied))).not.toContain(
      'LOCKBOX_KMS_PREVIOUS_SECRET',
    );
    for (const name of RETIRED_KEYS) expect(Object.keys(box.secret())).not.toContain(name);
  });

  it('removes what the secret still holds of a retired key', () => {
    const box = sandbox();
    const leftover = {
      LOCKBOX_KMS_PREVIOUS_SECRET: 'the-old-key',
      LOCKBOX_KMS_PREVIOUS_KEY_ID: 'local-dev',
      LOCKBOX_KMS_SECRET: 'the-old-key',
    };
    box.liveSecret({ ...sameDatabase, ...leftover });

    const run = box.deploy('prod', retire);

    expect(run.status).toBe(0);
    for (const key of Object.keys(leftover)) {
      expect(run.calls).toContain(
        `patch secret lockbox-secrets --type=json -p [{"op":"remove","path":"/data/${key}"}]`,
      );
    }
    // A remove of a key that is not there would fail.
    expect(run.calls).not.toContain('"path":"/data/LOCKBOX_KMS_KEY_ID"');
    expect(run.calls).not.toContain('"path":"/data/DATABASE_URL"');
    for (const name of RETIRED_KEYS) expect(Object.keys(box.secret())).not.toContain(name);
    expect(box.secret()).toMatchObject(sameDatabase);
  });

  it('stops when it cannot see what the secret still holds of a retired key', () => {
    const box = sandbox();
    box.liveSecret({ ...sameDatabase, LOCKBOX_KMS_SECRET: 'the-old-key' });

    const run = box.deploy('prod', { ...retire, STUB_GET_SECRET_FAIL: 'keys' });

    expect(run.status).not.toBe(0);
    expect(run.calls).not.toContain(' patch ');
    expect(run.calls).not.toContain('apply -k');
    expect(box.secret()).toMatchObject({ LOCKBOX_KMS_SECRET: 'the-old-key' });
  });

  it('checks the stored cards again once the vault runs without the retired key', () => {
    const box = sandbox();
    box.liveSecret({ ...sameDatabase, LOCKBOX_KMS_PREVIOUS_SECRET: 'the-old-key' });

    const run = box.deploy('prod', retire);

    expect(run.status).toBe(0);
    expect(
      run.calls.match(
        /^kubectl --context prod-cluster exec .* node dist\/admin\.js verify-keys(?:-for-retirement)?$/gm,
      ),
    ).toHaveLength(2);
    expect(run.calls.lastIndexOf('node dist/admin.js verify-keys')).toBeGreaterThan(
      run.calls.indexOf('rollout status deploy/hosted-fields'),
    );

    box.liveSecret({ LOCKBOX_KMS_PREVIOUS_SECRET: 'the-old-key' });
    const unreadable = box.deploy('prod', { ...retire, STUB_VERIFY_FAIL: 'after-rollout' });
    expect(unreadable.status).not.toBe(0);
    expect(unreadable.output).toContain('verify-keys failed');
  });

  it('binds the retirement check to the requested database and Transit settings after a failed apply', () => {
    const box = sandbox();
    box.liveSecret({
      ...sameDatabase,
      DATABASE_URL: 'postgresql://vault:pw@old.example.test:5432/lockbox',
      LOCKBOX_KMS_PREVIOUS_SECRET: 'the-old-key',
      LOCKBOX_KMS_PREVIOUS_KEY_ID: 'local-dev',
    });
    const interrupted = box.deploy('prod', {
      ...RUNNING.transit,
      STUB_REPLICAS: '0',
      LOCKBOX_DATABASE_MOVED: 'true',
      STUB_APPLY_K_FAIL: '1',
    });
    expect(interrupted.status).not.toBe(0);
    expect(interrupted.calls).toContain('apply -k');
    const held = box.secret();
    expect(held.DATABASE_URL).toBe(VALUES.prod.DATABASE_URL);
    expect(held.LOCKBOX_KMS_PREVIOUS_SECRET).toBe('the-old-key');

    // The pod still runs with the old URL, so the admin command rejects the target.
    const run = box.deploy('prod', { ...retire, STUB_EXEC_STATUS: '2' });
    expect(run.status).not.toBe(0);
    expect(run.calls).toContain(
      'exec -i -n lockbox vault-api-live -- node dist/admin.js verify-keys-for-retirement',
    );
    const target = [VALUES.prod.DATABASE_URL, VALUES.prod.LOCKBOX_TRANSIT_ADDR, 'lockbox'];
    expect(run.execStdin.trim()).toBe(createHash('sha256').update(target.join('\0')).digest('hex'));
    expect(changedNothing(run.calls)).toBe(true);
    expect(box.secret()).toEqual(held);
  });

  it('keeps the previous key when verify-keys fails on the running vault', () => {
    const box = sandbox();
    const held = { ...sameDatabase, LOCKBOX_KMS_PREVIOUS_SECRET: 'the-old-key' };
    box.liveSecret(held);

    // The report alone would allow the retire: "previous" is 0.
    const run = box.deploy('prod', { ...retire, STUB_VERIFY_FAIL: '1' });

    expect(run.status).not.toBe(0);
    expect(run.output).toContain('verify-keys failed on the running vault');
    expect(changedNothing(run.calls)).toBe(true);
    expect(box.secret()).toEqual(held);
  });

  it('retires no key while the running vault still uses its local key', () => {
    const box = sandbox();
    const held = { ...sameDatabase, LOCKBOX_KMS_SECRET: 'the-live-local-key' };
    box.liveSecret(held);

    const run = box.deploy('prod', { ...retire, ...RUNNING.local });

    expect(run.status).not.toBe(0);
    expect(run.output).toContain('deploy without LOCKBOX_RETIRE_PREVIOUS_KEY first');
    expect(run.calls).not.toContain('verify-keys');
    expect(changedNothing(run.calls)).toBe(true);
    expect(box.secret()).toEqual(held);
  });

  it('retires no key while a rollout of the vault is in flight', () => {
    const box = sandbox();
    const held = { ...sameDatabase, LOCKBOX_KMS_PREVIOUS_SECRET: 'the-old-key' };
    box.liveSecret(held);

    const run = box.deploy('prod', { ...retire, STUB_ROLLOUT_FAIL: 'vault-api' });

    expect(run.status).not.toBe(0);
    expect(run.output).toContain('a rollout of the vault has not finished');
    expect(run.calls).toContain('rollout status deploy/vault-api --timeout=60s');
    expect(run.calls).not.toContain('verify-keys');
    expect(changedNothing(run.calls)).toBe(true);
    expect(box.secret()).toEqual(held);
  });

  it('retires no key in a deploy that also changes the database', () => {
    const held = {
      ...sameDatabase,
      DATABASE_URL: 'postgresql://lockbox:pw@vault-postgres:5432/lockbox',
      LOCKBOX_KMS_PREVIOUS_SECRET: 'the-old-key',
    };
    for (const moved of [{}, { LOCKBOX_DATABASE_MOVED: 'true' }]) {
      const box = sandbox();
      box.liveSecret(held);

      const run = box.deploy('prod', { ...retire, ...moved });

      expect(run.status).not.toBe(0);
      expect(run.output).toContain('Retire the previous key in a deploy that changes nothing else');
      expect(run.calls).not.toContain('verify-keys');
      expect(changedNothing(run.calls)).toBe(true);
      expect(box.secret()).toEqual(held);
    }
  });
});

describe('deploy.sh prod network policy', { timeout: 60_000 }, () => {
  it('limits the namespace to its ingress controller and listed destinations', () => {
    const run = sandbox().deploy('prod', {
      INGRESS_NAMESPACE: 'ingress',
      VAULT_EGRESS: `${VALUES.prod.VAULT_EGRESS} 2001:db8:1::/64:5432`,
    });

    expect(run.status).toBe(0);
    for (const expected of [
      'kind: NetworkPolicy',
      'name: default-deny',
      'name: allow-dns',
      '{ protocol: UDP, port: 53 }',
      '{ protocol: TCP, port: 53 }',
      'name: vault-api-ingress',
      'name: hosted-fields-ingress',
      'name: acme-solver-ingress',
      'acme.cert-manager.io/http01-solver: "true"',
      '{ protocol: TCP, port: 8089 }',
      'name: vault-api-egress',
      'kubernetes.io/metadata.name: ingress',
      'cidr: "10.0.1.5/32"',
      'port: 5432',
      'cidr: "10.0.2.10/32"',
      'port: 8200',
      'cidr: "2001:db8:1::/64"',
    ]) {
      expect(run.applied).toContain(expected);
    }
    expect(run.applied.match(/^kind: NetworkPolicy$/gm)).toHaveLength(6);
    expect(run.applied.indexOf('kind: NetworkPolicy')).toBeLessThan(
      run.applied.indexOf('# apply -k'),
    );
  });

  it('changes nothing without an explicit list of outbound destinations', () => {
    const box = sandbox();
    for (const value of [
      undefined,
      '',
      '0.0.0.0/0:443',
      '::/0:443',
      '10.0.1.5/32',
      'db.example.test:5432',
      '10.0.1.999/32:5432',
      '10.0.0.0/7:5432',
      '10.0.1.5/33:5432',
      '2001:db8::/7:5432',
      '2001:db8::/129:5432',
      '2001:db8::1::/64:5432',
      '2001:db8::/64',
      '10.0.1.5/32:0',
      '10.0.1.5/32:65536',
      '10.0.1.5/32:99999',
      '10.0.1.5/32:5432 10.0.1.6/32',
    ]) {
      const run = box.deploy('prod', { VAULT_EGRESS: value });
      expect(run.status).not.toBe(0);
      expect(run.output).toContain('VAULT_EGRESS');
      expect(changedNothing(run.calls)).toBe(true);
    }
  });

  it('accepts ranges and ports at the edges of what the cluster takes', () => {
    const box = sandbox();
    for (const value of [
      '10.0.0.0/8:1',
      '255.255.255.255/32:65535',
      '::1/128:443',
      'fd00::/32:1',
    ]) {
      const run = box.deploy('prod', { VAULT_EGRESS: value });
      expect(run.status).toBe(0);
      expect(run.applied).toContain(`cidr: "${value.slice(0, value.lastIndexOf(':'))}"\n`);
    }
  });
});

describe('production examples', () => {
  const example = readFileSync(join(REPO_ROOT, 'scripts/values.prod.env.example'), 'utf8');
  const proxyPlaceholder = /^LOCKBOX_TRUST_PROXY=(.+)$/m.exec(example)?.[1];
  // Values of the example that work as they are.
  const DEFAULTS = ['REGISTRY', 'INGRESS_NAMESPACE', 'LOCKBOX_TRANSIT_KEY_NAME', 'CLUSTER_ISSUER'];

  it('do not suggest trusting the whole pod network', () => {
    for (const file of [
      'scripts/values.prod.env.example',
      'infra/k8s/lockbox-secrets.example.yaml',
      '.env.example',
    ]) {
      expect(readFileSync(join(REPO_ROOT, file), 'utf8')).not.toContain('10.42.0.0/16');
    }
  });

  it('show the same placeholder for the proxy addresses', () => {
    expect(proxyPlaceholder).toBeDefined();
    expect(readFileSync(join(REPO_ROOT, '.env.example'), 'utf8')).toContain(
      `\n# LOCKBOX_TRUST_PROXY=${proxyPlaceholder}\n`,
    );
    expect(
      readFileSync(join(REPO_ROOT, 'infra/k8s/lockbox-secrets.example.yaml'), 'utf8'),
    ).toContain(`\n  LOCKBOX_TRUST_PROXY: ${proxyPlaceholder}\n`);
  });

  it('leave the proxy addresses for the operator to fill in', { timeout: 60_000 }, () => {
    const box = sandbox();
    for (const value of [
      proxyPlaceholder,
      'traefik.kube-system.svc',
      '10.42.0.7/32,ingress',
      '10.42.0.7 10.42.0.8',
      '10.42.0.7,,10.42.0.8',
      '10.42.0.7,',
      '10.42.0.999',
      '10.42.0.7/7',
      '10.42.0.7/33',
      '10.42.0.0/0',
      '::/0',
      'fd00::/7',
      'fd00::1/129',
      'fd00::1::2',
      '10.42.0.7/24/8',
    ]) {
      const run = box.deploy('prod', { LOCKBOX_TRUST_PROXY: value });
      expect(run.status).not.toBe(0);
      expect(run.output).toContain('LOCKBOX_TRUST_PROXY');
      expect(changedNothing(run.calls)).toBe(true);
    }
  });

  it('accept the proxy addresses the vault accepts', { timeout: 60_000 }, () => {
    const box = sandbox();
    for (const value of [
      '10.42.0.7',
      '10.0.0.0/8',
      '10.42.0.7/32, 10.42.1.9',
      'fd00::1',
      '::ffff:10.42.0.7',
      'fd00:10:42::/48,10.42.0.7/32',
      '2001:db8:0:0:0:0:0:1/128',
    ]) {
      const run = box.deploy('prod', { LOCKBOX_TRUST_PROXY: value });
      expect(run.status).toBe(0);
      expect(box.secret()).toMatchObject({ LOCKBOX_TRUST_PROXY: value });
    }
  });

  it('are refused as long as they are not edited', { timeout: 60_000 }, () => {
    const box = sandbox();
    box.valuesFile('prod', example);

    const run = box.deploy('prod');

    expect(run.status).not.toBe(0);
    expect(run.output).toContain('placeholder');
    expect(run.output).not.toContain('uncommitted');
    expect(run.calls).toBe('');
  });

  it('hold no placeholder that a deploy accepts', { timeout: 60_000 }, () => {
    const shipped = [...example.matchAll(/^([A-Z_]+)=(.*)$/gm)].map(
      ([, name = '', value = '']) => [name, value.replace(/^"(.*)"$/, '$1')] as const,
    );
    const placeholders = shipped.filter(([name]) => !DEFAULTS.includes(name));
    expect(placeholders.map(([name]) => name)).toEqual([
      'LOCKBOX_KUBE_CONTEXT',
      'VAULT_HOST',
      'FIELDS_HOST',
      'ALLOWED_ORIGINS',
      'DATABASE_URL',
      'REDIS_URL',
      'LOCKBOX_TRUST_PROXY',
      'VAULT_EGRESS',
      'LOCKBOX_TRANSIT_ADDR',
      'LOCKBOX_TRANSIT_TOKEN',
    ]);

    const box = sandbox();
    for (const [name, value] of placeholders) {
      const run = box.deploy('prod', { [name]: value });
      expect(run.status).not.toBe(0);
      expect(run.output).toContain(name);
      expect(run.calls).toBe('');
    }
    // With the placeholders replaced, the rest of the example deploys.
    expect(
      box.deploy('prod', Object.fromEntries(shipped.filter(([name]) => DEFAULTS.includes(name))))
        .status,
    ).toBe(0);
  });

  it('name every setting a production deploy asks for', () => {
    for (const name of ['VAULT_EGRESS', 'INGRESS_NAMESPACE', 'LOCKBOX_TRUST_PROXY']) {
      expect(example).toMatch(new RegExp(`^${name}=`, 'm'));
    }
  });
});
