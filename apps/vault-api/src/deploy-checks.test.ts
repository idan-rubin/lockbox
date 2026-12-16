import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  REPO_ROOT,
  RUNNING,
  VALUES,
  type Values,
  appliedSecret,
  b64,
  changedNothing,
  cleanup,
  liveVault,
  sandbox,
} from './deploy-sandbox.js';

// What scripts/deploy.sh checks before it changes anything, and the settings it passes on to
// the vault. Runs against the stand-ins of deploy-sandbox.ts.

afterEach(cleanup);

const sameDatabase = liveVault();
const DATABASE = 'postgresql://vault:pw@db.example.test:5432/lockbox';
const SERVICE_ACCOUNT = {
  LOCKBOX_TRANSIT_AUTH: 'kubernetes',
  LOCKBOX_TRANSIT_K8S_ROLE: 'lockbox-vault',
  LOCKBOX_TRANSIT_TOKEN: undefined,
};
// As the vault lists them (config.ts).
const DEV_VALUES = /const DEV_SECRET_LITERALS = \[([^\]]*)\]/
  .exec(readFileSync(join(REPO_ROOT, 'apps/vault-api/src/config.ts'), 'utf8'))?.[1]
  ?.split(',')
  .map((value) => value.trim().replace(/^'(.*)'$/, '$1'))
  .filter((value) => value !== '');

describe('deploy.sh prod datastore addresses', { timeout: 120_000 }, () => {
  it('takes a database address only when it verifies the server certificate and name', () => {
    const box = sandbox();
    for (const query of [
      '',
      '?sslmode=require',
      '?sslmode=verify-ca',
      '?sslmode=disable&sslmode=verify-full',
      '?sslmode=verify-full&sslmode=require',
      '?options=sslmode=verify-full',
      '?application_name=vault#sslmode=verify-full',
      '?sslmode=verify-fullest',
      '?xsslmode=verify-full',
    ]) {
      const run = box.deploy('prod', { DATABASE_URL: `${DATABASE}${query}` });
      expect({ query, status: run.status }).toEqual({ query, status: 1 });
      expect(run.output).toContain('DATABASE_URL must set sslmode=verify-full');
      // The address holds the password, so no part of it is shown.
      expect(run.output).not.toContain('pw');
      expect(run.output).not.toContain('db.example.test');
      expect(run.calls).toBe('');
    }
    for (const query of [
      '?sslmode=verify-full',
      '?sslmode=verify-full&application_name=vault',
      '?application_name=vault&sslmode=verify-full#primary',
    ]) {
      // A cluster of its own each: a deploy over another database address is a move.
      const run = sandbox().deploy('prod', { DATABASE_URL: `${DATABASE}${query}` });
      expect({ query, status: run.status }).toEqual({ query, status: 0 });
    }
  });

  it('goes on without a setting when the address of the same database gains sslmode', () => {
    const box = sandbox();
    // As a deploy before this rule stored it.
    box.liveSecret({ ...sameDatabase, DATABASE_URL: DATABASE });

    const run = box.deploy('prod', RUNNING.transit);
    expect(run.status).toBe(0);
    expect(run.output).not.toContain('LOCKBOX_DATABASE_MOVED');
    expect(box.secret()).toMatchObject({ DATABASE_URL: VALUES.prod.DATABASE_URL });
  });

  it('takes a Redis address only when it uses TLS and holds a password', () => {
    const box = sandbox();
    for (const url of [
      'redis://:pw@cache.example.test:6379',
      'rediss://cache.example.test:6379',
      'rediss://vault@cache.example.test:6379',
      'rediss://vault:@cache.example.test:6379',
      'rediss://cache.example.test:6379/0?password=pw',
      'rediss://cache.example.test:6379/vault:pw@0',
      'rediss://cache.example.test:6379?vault:pw@0',
    ]) {
      const run = box.deploy('prod', { REDIS_URL: url });
      expect({ url, status: run.status }).toEqual({ url, status: 1 });
      expect(run.output).toContain('REDIS_URL must ');
      expect(run.output).not.toContain('pw');
      expect(run.output).not.toContain('cache.example.test');
      expect(run.calls).toBe('');
    }
    for (const url of [
      'rediss://:pw@cache.example.test:6379',
      'rediss://vault:pw@cache.example.test:6379/0',
      'rediss://:p@ss:w@cache.example.test',
    ]) {
      const run = box.deploy('prod', { REDIS_URL: url });
      expect({ url, status: run.status }).toEqual({ url, status: 0 });
    }
  });
});

describe('deploy.sh prod sign-in to the transit KMS', { timeout: 120_000 }, () => {
  it('passes the service account sign-in on and asks for no token with it', () => {
    const box = sandbox();

    const run = box.deploy('prod', SERVICE_ACCOUNT);
    expect(run.status).toBe(0);
    expect(box.secret()).toMatchObject({
      LOCKBOX_TRANSIT_ADDR: VALUES.prod.LOCKBOX_TRANSIT_ADDR,
      LOCKBOX_TRANSIT_AUTH: 'kubernetes',
      LOCKBOX_TRANSIT_K8S_ROLE: 'lockbox-vault',
    });
    expect(Object.keys(box.secret())).not.toContain('LOCKBOX_TRANSIT_TOKEN');
    expect(Object.keys(box.secret())).not.toContain('LOCKBOX_TRANSIT_K8S_MOUNT');
    expect(Object.keys(box.secret())).not.toContain('LOCKBOX_TRANSIT_K8S_JWT_PATH');

    const placed = {
      LOCKBOX_TRANSIT_K8S_MOUNT: 'clusters/prod-1',
      LOCKBOX_TRANSIT_K8S_JWT_PATH: '/var/run/secrets/tokens/transit',
    };
    expect(box.deploy('prod', { ...SERVICE_ACCOUNT, ...placed }).status).toBe(0);
    expect(box.secret()).toMatchObject(placed);

    // Back to a token: nothing of the other sign-in stays, and the default is not written.
    expect(box.deploy('prod').status).toBe(0);
    expect(box.secret()).toMatchObject({ LOCKBOX_TRANSIT_TOKEN: 'transit-token' });
    expect(Object.keys(box.secret()).filter((key) => /_AUTH$|_K8S_/.test(key))).toEqual([]);
    expect(box.deploy('prod', { LOCKBOX_TRANSIT_AUTH: 'token' }).status).toBe(0);
    expect(box.secret()).toMatchObject({ LOCKBOX_TRANSIT_AUTH: 'token' });
  });

  it('takes the token out of the cluster when the sign-in moves to the service account', () => {
    const applied = sandbox();
    expect(applied.deploy('prod').status).toBe(0);
    expect(applied.secret()).toMatchObject({ LOCKBOX_TRANSIT_TOKEN: 'transit-token' });
    expect(applied.deploy('prod', SERVICE_ACCOUNT).status).toBe(0);
    expect(Object.keys(applied.secret())).not.toContain('LOCKBOX_TRANSIT_TOKEN');

    // A token that something other than a deploy put there is not dropped by the apply.
    const byHand = sandbox();
    byHand.liveSecret({ ...sameDatabase, LOCKBOX_TRANSIT_TOKEN: 'a-token-set-by-hand' });
    const run = byHand.deploy('prod', { ...RUNNING.transit, ...SERVICE_ACCOUNT });
    expect(run.status).toBe(0);
    expect(Object.keys(byHand.secret())).not.toContain('LOCKBOX_TRANSIT_TOKEN');
    expect(run.calls).not.toContain('a-token-set-by-hand');
    expect(run.output).not.toContain('a-token-set-by-hand');
  });

  it('changes nothing for a sign-in the vault would refuse', () => {
    const box = sandbox();
    const cases: [string, Record<string, string | undefined>][] = [
      ['LOCKBOX_TRANSIT_TOKEN', { LOCKBOX_TRANSIT_TOKEN: undefined }],
      ['LOCKBOX_TRANSIT_TOKEN', { LOCKBOX_TRANSIT_AUTH: 'token', LOCKBOX_TRANSIT_TOKEN: '' }],
      ['LOCKBOX_TRANSIT_AUTH', { LOCKBOX_TRANSIT_AUTH: 'approle' }],
      ['LOCKBOX_TRANSIT_AUTH', { LOCKBOX_TRANSIT_AUTH: 'Kubernetes' }],
      ['LOCKBOX_TRANSIT_K8S_ROLE', { ...SERVICE_ACCOUNT, LOCKBOX_TRANSIT_K8S_ROLE: undefined }],
      // A token next to the service account sign-in.
      ['LOCKBOX_TRANSIT_TOKEN', { ...SERVICE_ACCOUNT, LOCKBOX_TRANSIT_TOKEN: 'transit-token' }],
      // Settings of the service account sign-in while the sign-in is a token.
      ['LOCKBOX_TRANSIT_AUTH', { LOCKBOX_TRANSIT_K8S_ROLE: 'lockbox-vault' }],
      ['LOCKBOX_TRANSIT_AUTH', { LOCKBOX_TRANSIT_K8S_MOUNT: 'kubernetes' }],
      ['LOCKBOX_TRANSIT_AUTH', { LOCKBOX_TRANSIT_K8S_JWT_PATH: '/var/run/token' }],
      ...['/kubernetes', 'kubernetes/', 'clusters//prod', 'clusters prod', '../sys', 'k8s?x'].map(
        (mount): [string, Record<string, string | undefined>] => [
          'LOCKBOX_TRANSIT_K8S_MOUNT',
          { ...SERVICE_ACCOUNT, LOCKBOX_TRANSIT_K8S_MOUNT: mount },
        ],
      ),
      [
        'LOCKBOX_TRANSIT_K8S_JWT_PATH',
        { ...SERVICE_ACCOUNT, LOCKBOX_TRANSIT_K8S_JWT_PATH: 'token' },
      ],
    ];
    for (const [named, values] of cases) {
      const run = box.deploy('prod', values);
      expect({ values, status: run.status }).toEqual({ values, status: 1 });
      expect(run.output).toContain(named);
      expect(run.output).not.toContain('transit-token');
      expect(run.calls).toBe('');
    }
  });

  it('moves the stored cards to the transit key with either sign-in', () => {
    for (const signIn of [{}, SERVICE_ACCOUNT]) {
      const box = sandbox();
      box.liveSecret({ ...sameDatabase, LOCKBOX_KMS_SECRET: 'the-live-local-key' });

      const cutover = box.deploy('prod', { ...RUNNING.local, ...signIn });
      expect(cutover.status).toBe(0);
      expect(box.secret()).toMatchObject({ LOCKBOX_KMS_PREVIOUS_SECRET: 'the-live-local-key' });
      expect(cutover.calls).toContain('vault-api-live -- node dist/admin.js verify-keys');

      const retired = box.deploy('prod', {
        ...RUNNING.transit,
        ...signIn,
        LOCKBOX_RETIRE_PREVIOUS_KEY: 'true',
      });
      expect(retired.status).toBe(0);
      expect(Object.keys(box.secret()).filter((key) => key.startsWith('LOCKBOX_KMS_'))).toEqual([]);
    }
  });
});

describe('deploy.sh settings passed on to the vault', { timeout: 120_000 }, () => {
  const LIMITS = {
    LOCKBOX_REVEAL_DAILY_CAP: '500',
    LOCKBOX_RETENTION_DAYS: '30',
    LOCKBOX_AUDIT_RETENTION_DAYS: '365',
    LOCKBOX_TENANT_TOKENIZATION_ATTEMPTS_PER_MINUTE: '250',
    LOCKBOX_MAX_CARDS_PER_USER: '1',
    LOCKBOX_MAX_CARDS_PER_TENANT: '1500',
    LOCKBOX_MAX_CARD_ROWS_PER_USER: '300',
    LOCKBOX_MAX_CARD_ROWS_PER_TENANT: '3000',
  };

  it('passes the limits and the previous session secret on, and drops them when unset', () => {
    for (const env of ['local', 'prod'] as const) {
      const box = sandbox();
      const given = { ...LIMITS, LOCKBOX_SESSION_PREVIOUS_SECRET: 'p'.repeat(32) };

      const run = box.deploy(env, given);
      expect(run.status).toBe(0);
      expect(run.applied).toContain(
        'observability: { accessLogs: false }\n      services: [ { name: hosted-fields, port: 80 } ]',
      );
      expect(box.secret()).toMatchObject(given);
      const session = box.secret().LOCKBOX_SESSION_SECRET;

      expect(box.deploy(env).status).toBe(0);
      expect(Object.keys(box.secret()).filter((key) => key in given)).toEqual([]);
      expect(box.secret().LOCKBOX_SESSION_SECRET).toBe(session);
    }
  });

  it.each(['USER', 'TENANT'])(
    'refuses contradictory card limits per %s before contacting the cluster',
    (scope) => {
      const active = `LOCKBOX_MAX_CARDS_PER_${scope}`;
      const rows = `LOCKBOX_MAX_CARD_ROWS_PER_${scope}`;
      const run = sandbox().deploy('prod', { [active]: '300', [rows]: '200' });
      expect(run.status).toBe(1);
      expect(run.output).toContain(rows);
      expect(run.calls).toBe('');
    },
  );

  it('changes nothing for a limit the vault would refuse', () => {
    const box = sandbox();
    for (const name of Object.keys(LIMITS)) {
      for (const value of [
        '0',
        '-1',
        '1.5',
        'ten',
        '01',
        ' 5',
        '1e3',
        '5 ',
        '99999999999999999999',
      ]) {
        const run = box.deploy('prod', { [name]: value });
        expect({ name, value, status: run.status }).toEqual({ name, value, status: 1 });
        expect(run.output).toContain(name);
        expect(run.calls).toBe('');
      }
    }
    const short = box.deploy('local', { LOCKBOX_AUDIT_RETENTION_DAYS: '364' });
    expect(short.status).toBe(1);
    expect(short.output).toContain('LOCKBOX_AUDIT_RETENTION_DAYS must be 365 or more');
    expect(short.calls).toBe('');
  });

  it('changes nothing for a previous session secret that is short or still the current one', () => {
    const box = sandbox();
    const current = 'the-session-secret-the-cluster-holds';
    box.liveSecret({ LOCKBOX_SESSION_SECRET: current });

    const short = box.deploy('local', { LOCKBOX_SESSION_PREVIOUS_SECRET: 'p'.repeat(31) });
    expect(short.status).toBe(1);
    expect(short.output).toContain('LOCKBOX_SESSION_PREVIOUS_SECRET must be at least 32');
    expect(short.calls).toBe('');

    const same = box.deploy('local', { LOCKBOX_SESSION_PREVIOUS_SECRET: current });
    expect(same.status).toBe(1);
    expect(same.output).toContain('LOCKBOX_SESSION_PREVIOUS_SECRET');
    expect(same.output).not.toContain(current);
    expect(changedNothing(same.calls)).toBe(true);
  });
});

describe('deploy.sh and the cluster kubectl points at', { timeout: 120_000 }, () => {
  it.each(['local', 'prod'] as const)('checks Traefik before changing %s', (env) => {
    const run = sandbox().deploy(env, { STUB_OLD_TRAEFIK: '1' });
    expect(run.status).toBe(1);
    expect(run.output).toContain('IngressRoute observability.accessLogs');
    expect(changedNothing(run.calls)).toBe(true);
  });

  it('asks production for the context to deploy to and changes nothing on another one', () => {
    const box = sandbox();

    const unnamed = box.deploy('prod', { LOCKBOX_KUBE_CONTEXT: undefined });
    expect(unnamed.status).not.toBe(0);
    expect(unnamed.output).toContain('LOCKBOX_KUBE_CONTEXT');
    expect(unnamed.calls).toBe('');

    const other = box.deploy('prod', { STUB_CONTEXT: 'staging-cluster' });
    expect(other.status).toBe(1);
    expect(other.output).toContain('"staging-cluster"');
    expect(other.output).toContain('"prod-cluster"');
    expect(other.calls).toBe('kubectl config current-context\n');

    const none = box.deploy('prod', { STUB_CONTEXT: '' });
    expect(none.status).toBe(1);
    expect(none.output).toContain('LOCKBOX_KUBE_CONTEXT');
    expect(none.calls).toBe('kubectl config current-context\n');

    const right = box.deploy('prod');
    expect(right.status).toBe(0);
    expect(
      right.calls.startsWith(
        'kubectl config current-context\nkubectl --context prod-cluster get secret ',
      ),
    ).toBe(true);
  });

  it('checks the context of a local deploy when one is named', () => {
    const box = sandbox();
    const named = { LOCKBOX_KUBE_CONTEXT: 'docker-desktop' };

    const other = box.deploy('local', named);
    expect(other.status).toBe(1);
    expect(other.output).toContain('"prod-cluster"');
    expect(other.output).toContain('"docker-desktop"');
    expect(other.calls).toBe('kubectl config current-context\n');

    expect(box.deploy('local', { ...named, STUB_CONTEXT: 'docker-desktop' }).status).toBe(0);
    expect(box.deploy('local').calls).not.toContain('current-context');
  });
});

describe('deploy.sh prod outbound ranges', { timeout: 120_000 }, () => {
  it('takes no range wider than /8 for IPv4 or /32 for IPv6', () => {
    const box = sandbox();
    for (const value of [
      '0.0.0.0/1:443 128.0.0.0/1:443',
      '::/1:443 8000::/1:443',
      '10.0.0.0/7:5432',
      'fd00::/8:5432',
      '2001:db8::/31:5432',
      '10.0.1.5/32:5432 2001:db8::/16:5432',
    ]) {
      const run = box.deploy('prod', { VAULT_EGRESS: value });
      expect({ value, status: run.status }).toEqual({ value, status: 1 });
      expect(run.output).toContain('VAULT_EGRESS');
      expect(run.output).toContain('/32 or narrower for IPv6');
      expect(run.calls).toBe('');
    }
    for (const value of ['10.0.0.0/8:5432', 'fd00::/32:5432', '2001:db8:1::/64:5432']) {
      const run = box.deploy('prod', { VAULT_EGRESS: value });
      expect({ value, status: run.status }).toEqual({ value, status: 0 });
      expect(run.applied).toContain(`cidr: "${value.slice(0, value.lastIndexOf(':'))}"\n`);
    }
    // The proxy list is the vault's to read, and it takes /8 for either family.
    expect(box.deploy('prod', { LOCKBOX_TRUST_PROXY: 'fd00::/8' }).status).toBe(0);
    expect(box.secret()).toMatchObject({ LOCKBOX_TRUST_PROXY: 'fd00::/8' });
  });
});

describe('deploy.sh commands in the vault pod', { timeout: 120_000 }, () => {
  const seed = JSON.stringify([{ tenantId: 't', publicKey: 'pk_test_seed', secretKey: 'sk_x' }]);
  const stuck = { STUB_EXEC_HANG: '1', LOCKBOX_EXEC_TIMEOUT: '1' };

  it('ends a check of the stored cards that does not return', () => {
    const box = sandbox();
    box.liveSecret({ ...sameDatabase, LOCKBOX_KMS_SECRET: 'the-live-local-key' });

    const run = box.deploy('prod', { ...RUNNING.local, ...stuck });

    expect(run.status).toBe(1);
    expect(run.calls).toMatch(
      /^timeout --foreground -k 10 1 kubectl --context prod-cluster exec -n lockbox vault-api-live -- node dist\/admin\.js verify-keys$/m,
    );
    expect(run.output).toContain('did not finish within 1 seconds (LOCKBOX_EXEC_TIMEOUT)');
    expect(run.calls).not.toContain('port-forward');
  });

  it('ends the check before a key is retired, and keeps the key', () => {
    const box = sandbox();
    const previousKey = {
      LOCKBOX_KMS_PREVIOUS_SECRET: 'the-old-key',
      LOCKBOX_KMS_PREVIOUS_KEY_ID: 'local-dev',
    };
    box.liveSecret({ ...sameDatabase, ...previousKey });

    const run = box.deploy('prod', {
      ...RUNNING.transit,
      ...stuck,
      LOCKBOX_RETIRE_PREVIOUS_KEY: 'true',
    });

    expect(run.status).toBe(1);
    expect(run.output).toContain('did not finish within 1 seconds (LOCKBOX_EXEC_TIMEOUT)');
    expect(changedNothing(run.calls)).toBe(true);
    expect(box.secret()).toMatchObject(previousKey);
  });

  it('ends a seeding that does not return, after the seed reached the pod', () => {
    const run = sandbox().deploy('local', { ...stuck, LOCKBOX_SEED: seed });

    expect(run.status).not.toBe(0);
    expect(run.calls).toMatch(
      /^timeout --foreground -k 10 1 kubectl exec -i -n lockbox vault-api-live -- node dist\/seed\.js$/m,
    );
    expect(run.execStdin).toBe(seed);
    expect(run.output).toContain('did not finish within 1 seconds (LOCKBOX_EXEC_TIMEOUT)');
  });

  it('does not take a command that was killed in the pod for one that ran out of time', () => {
    const seeded = sandbox().deploy('local', { LOCKBOX_SEED: seed, STUB_EXEC_STATUS: '137' });
    expect(seeded.status).toBe(137);
    expect(seeded.output).not.toContain('did not finish');

    const box = sandbox();
    box.liveSecret({ ...sameDatabase, LOCKBOX_KMS_SECRET: 'the-live-local-key' });
    const checked = box.deploy('prod', { ...RUNNING.local, STUB_EXEC_STATUS: '124' });
    expect(checked.status).toBe(1);
    expect(checked.output).toContain('verify-keys failed');
    expect(checked.output).not.toContain('did not finish');
  });

  it('gives the commands ten minutes unless told otherwise', () => {
    const box = sandbox();
    box.liveSecret({ ...sameDatabase, LOCKBOX_KMS_SECRET: 'the-live-local-key' });

    const run = box.deploy('prod', { ...RUNNING.local, LOCKBOX_SEED: seed });

    expect(run.status).toBe(0);
    const kubectl = 'kubectl --context prod-cluster exec';
    expect(run.calls).toMatch(
      new RegExp(`^timeout --foreground -k 10 600 ${kubectl} -n lockbox .* verify-keys$`, 'm'),
    );
    expect(run.calls).toMatch(
      new RegExp(
        `^timeout --foreground -k 10 600 ${kubectl} -i -n lockbox .* dist/seed\\.js$`,
        'm',
      ),
    );
    expect(run.execStdin).toBe(seed);

    for (const value of ['0', '-5', '10m', '1.5', '01']) {
      const refused = box.deploy('prod', { LOCKBOX_EXEC_TIMEOUT: value });
      expect({ value, status: refused.status }).toEqual({ value, status: 1 });
      expect(refused.output).toContain('LOCKBOX_EXEC_TIMEOUT');
      expect(refused.calls).toBe('');
    }
  });

  it('runs the commands without a deadline on a machine that has no timeout tool', () => {
    const box = sandbox();
    box.liveSecret({ ...sameDatabase, LOCKBOX_KMS_SECRET: 'the-live-local-key' });

    const run = box.deploy('prod', { ...RUNNING.local, LOCKBOX_SEED: seed, STUB_NO_TIMEOUT: '1' });

    expect(run.status).toBe(0);
    // It looked for the tool, under both of its names, and went on without it.
    expect(run.calls).toMatch(/^timeout -k 10 600 true$/m);
    expect(run.calls).toMatch(/^gtimeout -k 10 600 true$/m);
    expect(run.calls).not.toMatch(/timeout .*kubectl/);
    const kubectl = 'kubectl --context prod-cluster exec';
    expect(run.calls).toContain(`${kubectl} -n lockbox vault-api-live -- node dist/admin.js`);
    expect(run.calls).toContain(`${kubectl} -i -n lockbox vault-api-live -- node dist/seed.js`);
    expect(run.execStdin).toBe(seed);
  });

  it('takes the tool under the name gtimeout where that is the one the machine has', () => {
    const box = sandbox();
    box.liveSecret({ ...sameDatabase, LOCKBOX_KMS_SECRET: 'the-live-local-key' });

    const run = box.deploy('prod', {
      ...RUNNING.local,
      LOCKBOX_SEED: seed,
      STUB_NO_TIMEOUT: 'timeout',
    });

    expect(run.status).toBe(0);
    const kubectl = 'kubectl --context prod-cluster exec';
    expect(run.calls).toMatch(
      new RegExp(`^gtimeout --foreground -k 10 600 ${kubectl} -n lockbox .* verify-keys$`, 'm'),
    );
    expect(run.calls).toMatch(
      new RegExp(
        `^gtimeout --foreground -k 10 600 ${kubectl} -i -n lockbox .* dist/seed\\.js$`,
        'm',
      ),
    );
    expect(run.execStdin).toBe(seed);
  });
});

describe('seed-tenant.sh by itself', { timeout: 120_000 }, () => {
  const seed = JSON.stringify([{ tenantId: 't', publicKey: 'pk_test_seed', secretKey: 'sk_x' }]);

  it('pipes the seed to the vault pod under the deadline', () => {
    const run = sandbox().seed(seed);

    expect(run.status).toBe(0);
    expect(run.calls).toMatch(
      /^timeout --foreground -k 10 600 kubectl exec -i -n lockbox vault-api-live -- node dist\/seed\.js$/m,
    );
    expect(run.execStdin).toBe(seed);
    expect(run.calls).not.toContain('pk_test_seed');
  });

  it('ends a seeding that does not return', () => {
    const run = sandbox().seed(seed, { STUB_EXEC_HANG: '1', LOCKBOX_EXEC_TIMEOUT: '1' });

    expect(run.status).toBe(124);
    expect(run.output).toContain('did not finish within 1 seconds (LOCKBOX_EXEC_TIMEOUT)');
    expect(run.execStdin).toBe(seed);
  });

  it('starts nothing with a deadline that is not a number of seconds', () => {
    const box = sandbox();
    for (const value of ['0', '-5', '10m', '1.5', '01']) {
      const run = box.seed(seed, { LOCKBOX_EXEC_TIMEOUT: value });
      expect({ value, status: run.status }).toEqual({ value, status: 1 });
      expect(run.output).toContain('LOCKBOX_EXEC_TIMEOUT');
      expect(run.calls).toBe('');
    }
  });
});

describe('deploy.sh and secrets the cluster already holds', { timeout: 120_000 }, () => {
  it('changes nothing over a session secret the vault would refuse to start with', () => {
    for (const env of ['local', 'prod'] as const) {
      const box = sandbox();
      const short = 's'.repeat(31);
      box.liveSecret({ LOCKBOX_SESSION_SECRET: short });

      const run = box.deploy(env);
      expect(run.status).toBe(1);
      expect(run.output).toContain('LOCKBOX_SESSION_SECRET');
      expect(run.output).toContain('32');
      expect(run.output).not.toContain(short);
      expect(changedNothing(run.calls)).toBe(true);
      expect(box.secret()).toEqual({ LOCKBOX_SESSION_SECRET: short });

      // 32 are enough, and a newline at the end counts as the vault counts it.
      for (const enough of ['s'.repeat(32), `${short}\n`]) {
        box.liveSecret({ LOCKBOX_SESSION_SECRET: enough, REDIS_URL: VALUES[env].REDIS_URL });
        expect(box.deploy(env).status).toBe(0);
        expect(box.secret()).toMatchObject({ LOCKBOX_SESSION_SECRET: enough });
      }
    }
  });

  it('changes nothing over a development value where the production vault refuses it', () => {
    expect(DEV_VALUES).toContain('dev-session-secret-change-me-please');
    for (const value of DEV_VALUES ?? []) {
      const session = sandbox();
      session.liveSecret({ LOCKBOX_SESSION_SECRET: value });
      const run = session.deploy('prod');
      expect({ value, status: run.status }).toEqual({ value, status: 1 });
      expect(run.output).toContain('LOCKBOX_SESSION_SECRET');
      expect(changedNothing(run.calls)).toBe(true);

      // The key of the earlier release stays under its own name until it is retired.
      const key = sandbox();
      key.liveSecret({ ...sameDatabase, LOCKBOX_KMS_SECRET: value });
      const kept = key.deploy('prod', RUNNING.local);
      expect({ value, status: kept.status }).toEqual({ value, status: 1 });
      expect(kept.output).toContain('LOCKBOX_KMS_SECRET');
      expect(kept.output).toContain('LOCKBOX_KMS_PREVIOUS_SECRET');
      expect(changedNothing(kept.calls)).toBe(true);
      expect(key.secret()).toMatchObject({ LOCKBOX_KMS_SECRET: value });

      // A key the deploy does not manage is carried as it is.
      const other = sandbox();
      other.liveSecret({ ...sameDatabase, LOCKBOX_VAULT_TOKEN: value });
      const carried = other.deploy('prod', RUNNING.transit);
      expect({ value, status: carried.status }).toEqual({ value, status: 1 });
      expect(carried.output).toContain('LOCKBOX_VAULT_TOKEN');
      expect(changedNothing(carried.calls)).toBe(true);

      for (const name of ['LOCKBOX_TRANSIT_TOKEN', 'LOCKBOX_SESSION_PREVIOUS_SECRET']) {
        const given = sandbox().deploy('prod', { [name]: value });
        expect({ name, value, status: given.status }).toEqual({ name, value, status: 1 });
        expect(given.output).toContain(name);
        expect(given.calls).toBe('');
      }
    }

    // The way out for the key: out of LOCKBOX_KMS_SECRET, and given as the previous key.
    const box = sandbox();
    box.liveSecret(sameDatabase);
    const run = box.deploy('prod', {
      ...RUNNING.local,
      LOCKBOX_KMS_PREVIOUS_SECRET: 'local-dev-secret-change-me',
      LOCKBOX_KMS_PREVIOUS_KEY_ID: 'local-dev',
    });
    expect(run.status).toBe(0);
    expect(appliedSecret(run.applied)).toMatchObject({
      LOCKBOX_KMS_PREVIOUS_SECRET: b64('local-dev-secret-change-me'),
      LOCKBOX_KMS_PREVIOUS_KEY_ID: b64('local-dev'),
    });
    expect(Object.keys(box.secret())).not.toContain('LOCKBOX_KMS_SECRET');

    // And the deploy that retires the key is not held up by the value it removes.
    const retiring = sandbox();
    retiring.liveSecret({ ...sameDatabase, LOCKBOX_KMS_SECRET: 'local-dev-secret-change-me' });
    const retired = retiring.deploy('prod', {
      ...RUNNING.transit,
      LOCKBOX_RETIRE_PREVIOUS_KEY: 'true',
    });
    expect(retired.status).toBe(0);
    expect(Object.keys(retiring.secret())).not.toContain('LOCKBOX_KMS_SECRET');
  });

  it('changes nothing over a local key too short for the local vault', () => {
    const box = sandbox();
    const held = {
      LOCKBOX_SESSION_SECRET: 's'.repeat(32),
      LOCKBOX_KMS_SECRET: 'local-dev-secret-change-me',
    };
    box.liveSecret(held);

    const run = box.deploy('local');
    expect(run.status).toBe(1);
    expect(run.output).toContain('LOCKBOX_KMS_SECRET');
    expect(run.output).not.toContain(held.LOCKBOX_KMS_SECRET);
    expect(changedNothing(run.calls)).toBe(true);
    expect(box.secret()).toEqual(held);

    // A development value that is long enough is the local vault's to take.
    box.liveSecret({
      LOCKBOX_SESSION_SECRET: 'dev-session-secret-change-me-please',
      LOCKBOX_KMS_SECRET: 'k'.repeat(32),
    });
    expect(box.deploy('local').status).toBe(0);
  });
});

describe('the production examples and what a deploy takes', { timeout: 120_000 }, () => {
  const values = readFileSync(join(REPO_ROOT, 'scripts/values.prod.env.example'), 'utf8');
  const secrets = readFileSync(join(REPO_ROOT, 'infra/k8s/lockbox-secrets.example.yaml'), 'utf8');
  /** A value of an example with its placeholders filled in. */
  const filled = (value: string) =>
    value.replace(/REPLACE_ME[A-Z_]*/g, 'filled-in-by-the-operator-0123456789');
  const inValues = (name: string) => new RegExp(`^${name}=(.*)$`, 'm').exec(values)?.[1] ?? '';
  const inSecret = (name: string) => new RegExp(`^  ${name}: (.*)$`, 'm').exec(secrets)?.[1] ?? '';

  it('show the datastore addresses in the form a production deploy takes', () => {
    for (const shown of [inValues, inSecret]) {
      const run = sandbox().deploy('prod', {
        DATABASE_URL: filled(shown('DATABASE_URL')),
        REDIS_URL: filled(shown('REDIS_URL')),
      });
      expect(run.status).toBe(0);
    }
  });

  it('list the optional settings commented out, one to a line, as a deploy takes them', () => {
    const optional = [...values.matchAll(/^# (LOCKBOX_[A-Z0-9_]+)=(.*)$/gm)]
      .map(([, name = '', value = '']) => [name, value] as const)
      .filter(([name]) => name !== 'LOCKBOX_SEED');
    expect(optional.map(([name]) => name)).toEqual([
      'LOCKBOX_TRANSIT_AUTH',
      'LOCKBOX_TRANSIT_K8S_ROLE',
      'LOCKBOX_TRANSIT_K8S_MOUNT',
      'LOCKBOX_TRANSIT_K8S_JWT_PATH',
      'LOCKBOX_SESSION_PREVIOUS_SECRET',
      'LOCKBOX_REVEAL_DAILY_CAP',
      'LOCKBOX_RETENTION_DAYS',
      'LOCKBOX_AUDIT_RETENTION_DAYS',
      'LOCKBOX_TENANT_TOKENIZATION_ATTEMPTS_PER_MINUTE',
      'LOCKBOX_MAX_CARDS_PER_USER',
      'LOCKBOX_MAX_CARDS_PER_TENANT',
      'LOCKBOX_MAX_CARD_ROWS_PER_USER',
      'LOCKBOX_MAX_CARD_ROWS_PER_TENANT',
      'LOCKBOX_EXEC_TIMEOUT',
      'LOCKBOX_VAULT_STARTUP_SECONDS',
    ]);
    // The example shows the service account sign-in, which takes no token.
    const set: Values = {
      ...Object.fromEntries(optional.map(([name, value]) => [name, filled(value)])),
      LOCKBOX_TRANSIT_TOKEN: undefined,
    };
    const box = sandbox();

    // A placeholder among them is refused like the others when the line is put to use as it is.
    const placeholders = optional.filter(([, value]) => value.includes('REPLACE_ME'));
    expect(placeholders.map(([name]) => name)).toEqual([
      'LOCKBOX_TRANSIT_K8S_ROLE',
      'LOCKBOX_SESSION_PREVIOUS_SECRET',
    ]);
    for (const [name, value] of placeholders) {
      const run = box.deploy('prod', { ...set, [name]: value });
      expect({ name, status: run.status }).toEqual({ name, status: 1 });
      expect(run.output).toContain(`${name} still holds a placeholder`);
      expect(run.calls).toBe('');
    }

    expect(box.deploy('prod', set).status).toBe(0);
    const {
      LOCKBOX_EXEC_TIMEOUT: deadline,
      LOCKBOX_VAULT_STARTUP_SECONDS: startup,
      LOCKBOX_TRANSIT_TOKEN: token,
      ...passedOn
    } = set;
    expect(startup).toBe('7200');
    expect(deadline).toBe('600');
    expect(token).toBeUndefined();
    expect(box.secret()).toMatchObject(passedOn);
    expect(Object.keys(box.secret())).not.toContain('LOCKBOX_EXEC_TIMEOUT');
    expect(Object.keys(box.secret())).not.toContain('LOCKBOX_VAULT_STARTUP_SECONDS');
  });

  it('show in the example Secret only keys that a production deploy writes', () => {
    const shown = [...secrets.matchAll(/^ {2}(?:# )?([A-Z][A-Z0-9_]*): /gm)].map(
      ([, key = '']) => key,
    );
    expect(shown).toEqual(
      expect.arrayContaining([
        'DATABASE_URL',
        'REDIS_URL',
        'LOCKBOX_TRUST_PROXY',
        'LOCKBOX_SESSION_SECRET',
        'LOCKBOX_TRANSIT_ADDR',
        'LOCKBOX_TRANSIT_TOKEN',
        'LOCKBOX_TRANSIT_KEY_NAME',
        'LOCKBOX_TRANSIT_AUTH',
        'LOCKBOX_TRANSIT_K8S_ROLE',
      ]),
    );

    // Everything a production deploy writes, with either sign-in and every optional setting.
    const written = new Set<string>();
    for (const given of [
      { LOCKBOX_SESSION_PREVIOUS_SECRET: 'p'.repeat(32), LOCKBOX_REVEAL_DAILY_CAP: '500' },
      {
        ...SERVICE_ACCOUNT,
        LOCKBOX_TRANSIT_K8S_MOUNT: 'kubernetes',
        LOCKBOX_TRANSIT_K8S_JWT_PATH: '/var/run/secrets/tokens/transit',
        LOCKBOX_RETENTION_DAYS: '30',
        LOCKBOX_AUDIT_RETENTION_DAYS: '400',
        LOCKBOX_TENANT_TOKENIZATION_ATTEMPTS_PER_MINUTE: '250',
        LOCKBOX_MAX_CARDS_PER_USER: '5',
        LOCKBOX_MAX_CARDS_PER_TENANT: '1500',
        LOCKBOX_MAX_CARD_ROWS_PER_USER: '300',
        LOCKBOX_MAX_CARD_ROWS_PER_TENANT: '3000',
      },
    ]) {
      const box = sandbox();
      expect(box.deploy('prod', given).status).toBe(0);
      for (const key of Object.keys(box.secret())) written.add(key);
    }
    expect(shown.filter((key) => !written.has(key))).toEqual([]);
  });
});
