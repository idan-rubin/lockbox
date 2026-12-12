import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

// Runs scripts/deploy.sh against stand-ins for docker, kubectl, kustomize and curl, inside a
// throwaway copy of the scripts and manifests. Nothing is built, pushed or applied.

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const VAULT_DIGEST = `sha256:${'1'.repeat(64)}`;
const FIELDS_DIGEST = `sha256:${'2'.repeat(64)}`;
const NO_CARDS =
  '{"command":"verify-keys","total":0,"current":0,"previous":0,"unknown":0,"unreadable":0,"unknownKeyIds":[]}';

const STUBS: Record<string, string[]> = {
  kubectl: [
    '#!/usr/bin/env bash',
    'printf "kubectl %s\\n" "$*" >> "$STUB_DIR/calls.log"',
    'case " $* " in',
    '  *" get secret "*)',
    '    [ -n "$(ls -A "$STUB_DIR/live-secret")" ] || exit 1',
    '    key="$(printf "%s" "$*" | sed -n "s/.*{\\.data\\.\\([A-Za-z0-9_]*\\)}.*/\\1/p")"',
    '    if [ -f "$STUB_DIR/live-secret/$key" ]; then base64 < "$STUB_DIR/live-secret/$key" | tr -d "\\n"; fi',
    '    ;;',
    '  *" get deploy "*)',
    '    [ -n "${STUB_LIVE_KMS:-}" ] || exit 1',
    '    case "$*" in',
    '      *LOCKBOX_KMS*) printf "%s" "$STUB_LIVE_KMS" ;;',
    '      *LOCKBOX_VAULT_PROVIDER*) printf envelope ;;',
    '      *NODE_ENV*) printf development ;;',
    '    esac',
    '    ;;',
    '  *" create "*) printf "created: %s\\n" "$*" ;;',
    '  *" apply -f - "*) { printf "# apply -f -\\n"; cat; } >> "$STUB_DIR/applied.log" ;;',
    '  *" apply -k "*)',
    '    { printf "# apply -k\\n"; cat "${@: -1}/kustomization.yaml"; } >> "$STUB_DIR/applied.log"',
    '    ;;',
    '  *" exec "*)',
    '    case " $* " in *" -i "*) cat > "$STUB_DIR/exec-stdin.log" ;; esac',
    '    case "$*" in *verify-keys*) cat "$STUB_DIR/verify-report" ;; esac',
    '    ;;',
    'esac',
    'exit 0',
  ],
  docker: [
    '#!/usr/bin/env bash',
    'printf "docker %s\\n" "$*" >> "$STUB_DIR/calls.log"',
    'ref="${@: -1}"',
    `case "$ref" in *vault-api*) digest=${VAULT_DIGEST} ;; *) digest=${FIELDS_DIGEST} ;; esac`,
    'case "$1" in',
    '  push) echo "${ref##*:}: digest: $digest size: 1234" ;;',
    // Docker lists Docker Hub images without the registry host.
    '  inspect) repo="${ref%:*}"; echo "${repo#docker.io/}@$digest" ;;',
    'esac',
    'exit 0',
  ],
  kustomize: [
    '#!/usr/bin/env bash',
    'printf "kustomize %s\\n" "$*" >> "$STUB_DIR/calls.log"',
    '[ -z "${STUB_KUSTOMIZE_FAIL:-}" ] || exit 1',
    'printf "# pinned %s\\n" "$*" >> kustomization.yaml',
  ],
  curl: ['#!/usr/bin/env bash', 'exit 0'],
};

const COMMON = {
  REGISTRY: 'acme',
  VAULT_HOST: 'vault.example.test',
  FIELDS_HOST: 'fields.example.test',
  ALLOWED_ORIGINS: 'https://app.example.test',
};

const VALUES = {
  local: {
    ...COMMON,
    DATABASE_URL: 'postgresql://lockbox:lockbox@vault-postgres:5432/lockbox',
    REDIS_URL: 'redis://vault-redis:6379',
  },
  prod: {
    ...COMMON,
    DATABASE_URL: 'postgresql://vault:pw@db.example.test:5432/lockbox?sslmode=verify-full',
    REDIS_URL: 'rediss://:pw@cache.example.test:6379',
    LOCKBOX_TRANSIT_ADDR: 'https://transit.example.test:8200',
    LOCKBOX_TRANSIT_TOKEN: 'transit-token',
    LOCKBOX_TRUST_PROXY: '10.42.0.7/32',
    VAULT_EGRESS: '10.0.1.5/32:5432 10.0.1.6/32:6379 10.0.2.10/32:8200',
  },
} as const;

type Values = Record<string, string | undefined>;

const sandboxes: string[] = [];
afterEach(() => {
  for (const dir of sandboxes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'lockbox-deploy-'));
  sandboxes.push(root);
  const repo = join(root, 'repo');
  const stub = join(root, 'stub');
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  mkdirSync(join(stub, 'bin'), { recursive: true });
  mkdirSync(join(stub, 'live-secret'));
  for (const name of ['deploy.sh', 'seed-tenant.sh']) {
    cpSync(join(REPO_ROOT, 'scripts', name), join(repo, 'scripts', name));
  }
  cpSync(join(REPO_ROOT, 'infra/k8s'), join(repo, 'infra/k8s'), { recursive: true });
  for (const [name, lines] of Object.entries(STUBS)) {
    writeFileSync(join(stub, 'bin', name), `${lines.join('\n')}\n`, { mode: 0o755 });
  }
  writeFileSync(join(stub, 'verify-report'), `${NO_CARDS}\n`);

  const identity = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid'];
  for (const args of [
    ['init', '-q'],
    ['add', '-A'],
    ['commit', '-q', '-m', 'init'],
  ]) {
    const done = spawnSync('git', [...identity, '-c', 'commit.gpgsign=false', ...args], {
      cwd: repo,
      encoding: 'utf8',
    });
    if (done.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${done.stderr}`);
  }

  const read = (name: string) =>
    existsSync(join(stub, name)) ? readFileSync(join(stub, name), 'utf8') : '';

  return {
    overlay: (env: 'local' | 'prod') => join(repo, 'infra/k8s/overlays', env, 'kustomization.yaml'),
    /** What the cluster already holds in lockbox-secrets. */
    liveSecret(values: Record<string, string>) {
      for (const [key, value] of Object.entries(values)) {
        writeFileSync(join(stub, 'live-secret', key), value);
      }
    },
    verifyReport(report: Record<string, unknown>) {
      writeFileSync(join(stub, 'verify-report'), `${JSON.stringify(report)}\n`);
    },
    deploy(env: 'local' | 'prod', extra: Values = {}) {
      for (const log of ['calls.log', 'applied.log', 'exec-stdin.log']) {
        rmSync(join(stub, log), { force: true });
      }
      const done = spawnSync('bash', ['scripts/deploy.sh', env], {
        cwd: repo,
        encoding: 'utf8',
        env: {
          PATH: `${join(stub, 'bin')}:${process.env.PATH ?? ''}`,
          HOME: root,
          STUB_DIR: stub,
          ...VALUES[env],
          ...extra,
        },
      });
      return {
        status: done.status,
        output: `${done.stdout}${done.stderr}`,
        calls: read('calls.log'),
        applied: read('applied.log'),
        execStdin: read('exec-stdin.log'),
      };
    },
  };
}

const changedNothing = (calls: string) => !/ apply |docker /.test(calls);

describe('deploy.sh', { timeout: 60_000 }, () => {
  it('pins both images by the digest of what was pushed', () => {
    const run = sandbox().deploy('local');
    expect(run.status).toBe(0);
    expect(run.applied).toContain(
      `# pinned edit set image lockbox/vault-api=acme/lockbox-vault-api@${VAULT_DIGEST} ` +
        `lockbox/hosted-fields=acme/lockbox-hosted-fields@${FIELDS_DIGEST}`,
    );
  });

  it.fails('pins images whose registry is written with the Docker Hub host', () => {
    const run = sandbox().deploy('local', { REGISTRY: 'docker.io/acme' });
    expect(run.status).toBe(0);
    expect(run.applied).toContain(
      `lockbox/vault-api=docker.io/acme/lockbox-vault-api@${VAULT_DIGEST} `,
    );
  });

  it.fails('keeps an uncommitted overlay edit when the deploy fails', () => {
    const box = sandbox();
    appendFileSync(box.overlay('local'), '# a local note\n');
    const edited = readFileSync(box.overlay('local'), 'utf8');

    const run = box.deploy('local', { STUB_KUSTOMIZE_FAIL: '1' });

    expect(run.status).not.toBe(0);
    expect(readFileSync(box.overlay('local'), 'utf8')).toBe(edited);
  });

  it.fails('keeps an uncommitted overlay edit after a deploy and drops the digest pin', () => {
    const box = sandbox();
    appendFileSync(box.overlay('local'), '# a local note\n');
    const edited = readFileSync(box.overlay('local'), 'utf8');

    const run = box.deploy('local');

    expect(run.status).toBe(0);
    expect(run.applied).toContain('# pinned edit set image');
    expect(readFileSync(box.overlay('local'), 'utf8')).toBe(edited);
  });

  it.fails('seeds tenants through the running vault and keeps keys out of arguments', () => {
    const secretKey = 'sk_test_a-seed-key-that-must-stay-private';
    const seed = JSON.stringify([{ tenantId: 't', publicKey: 'pk_test_seed', secretKey }]);

    const run = sandbox().deploy('local', { LOCKBOX_SEED: seed });

    expect(run.status).toBe(0);
    expect(run.calls).toContain('exec -i -n lockbox deploy/vault-api -- node dist/seed.js');
    expect(run.execStdin).toBe(seed);
    expect(run.calls).not.toContain(secretKey);
    expect(run.applied).not.toContain(secretKey);
  });
});

describe('deploy.sh prod over a running vault', { timeout: 60_000 }, () => {
  const sameDatabase = { DATABASE_URL: VALUES.prod.DATABASE_URL };

  it.fails('carries the local key of the running vault forward as the previous key', () => {
    const box = sandbox();
    box.liveSecret({ ...sameDatabase, LOCKBOX_KMS_SECRET: 'the-live-local-key' });

    const run = box.deploy('prod', { STUB_LIVE_KMS: 'local' });

    expect(run.status).toBe(0);
    expect(run.calls).toContain('--from-literal=LOCKBOX_KMS_PREVIOUS_SECRET=the-live-local-key');
    expect(run.calls).toContain('--from-literal=LOCKBOX_KMS_PREVIOUS_KEY_ID=local-dev');
    const verified = run.calls.indexOf('deploy/vault-api -- node dist/admin.js verify-keys');
    expect(verified).toBeGreaterThan(run.calls.indexOf('rollout status deploy/vault-api'));
  });

  it.fails('changes nothing when the key that wrapped the stored cards cannot be found', () => {
    const box = sandbox();
    box.liveSecret(sameDatabase);

    const run = box.deploy('prod', { STUB_LIVE_KMS: 'local' });

    expect(run.status).not.toBe(0);
    expect(run.output).toContain('LOCKBOX_KMS_PREVIOUS_SECRET');
    expect(changedNothing(run.calls)).toBe(true);
  });

  it.fails('changes nothing when the database address differs until the move is confirmed', () => {
    const box = sandbox();
    box.liveSecret({ DATABASE_URL: 'postgresql://lockbox:pw@vault-postgres:5432/lockbox' });

    const refused = box.deploy('prod', { STUB_LIVE_KMS: 'transit' });
    expect(refused.status).not.toBe(0);
    expect(refused.output).toContain('LOCKBOX_DATABASE_MOVED');
    expect(changedNothing(refused.calls)).toBe(true);

    const confirmed = box.deploy('prod', {
      STUB_LIVE_KMS: 'transit',
      LOCKBOX_DATABASE_MOVED: 'true',
    });
    expect(confirmed.status).toBe(0);
  });

  it.fails('retires the previous key only once no stored card depends on it', () => {
    const box = sandbox();
    box.liveSecret({
      ...sameDatabase,
      LOCKBOX_KMS_PREVIOUS_SECRET: 'the-old-key',
      LOCKBOX_KMS_PREVIOUS_KEY_ID: 'local-dev',
    });
    const live = { STUB_LIVE_KMS: 'transit' };
    const report = { command: 'verify-keys', total: 2, current: 0, previous: 2 };

    const kept = box.deploy('prod', live);
    expect(kept.status).toBe(0);
    expect(kept.calls).toContain('--from-literal=LOCKBOX_KMS_PREVIOUS_SECRET=the-old-key');

    box.verifyReport({ ...report, unknown: 0, unreadable: 0 });
    const refused = box.deploy('prod', { ...live, LOCKBOX_RETIRE_PREVIOUS_KEY: 'true' });
    expect(refused.status).not.toBe(0);
    expect(changedNothing(refused.calls)).toBe(true);

    box.verifyReport({ ...report, current: 2, previous: 0, unknown: 0, unreadable: 0 });
    const retired = box.deploy('prod', { ...live, LOCKBOX_RETIRE_PREVIOUS_KEY: 'true' });
    expect(retired.status).toBe(0);
    expect(retired.calls).not.toContain('LOCKBOX_KMS_PREVIOUS');
  });
});

describe('deploy.sh prod network policy', { timeout: 60_000 }, () => {
  it.fails('limits the namespace to its ingress controller and listed destinations', () => {
    const run = sandbox().deploy('prod', { INGRESS_NAMESPACE: 'ingress' });

    expect(run.status).toBe(0);
    for (const expected of [
      'kind: NetworkPolicy',
      'name: default-deny',
      'kubernetes.io/metadata.name: ingress',
      'cidr: 10.0.1.5/32',
      'port: 5432',
      'cidr: 10.0.2.10/32',
      'port: 8200',
    ]) {
      expect(run.applied).toContain(expected);
    }
    expect(run.applied.indexOf('kind: NetworkPolicy')).toBeLessThan(
      run.applied.indexOf('# apply -k'),
    );
  });

  it.fails('changes nothing without an explicit list of outbound destinations', () => {
    const box = sandbox();
    for (const value of [undefined, '', '0.0.0.0/0:443', '10.0.1.5/32', 'db.example.test:5432']) {
      const run = box.deploy('prod', { VAULT_EGRESS: value });
      expect(run.status).not.toBe(0);
      expect(run.output).toContain('VAULT_EGRESS');
      expect(changedNothing(run.calls)).toBe(true);
    }
  });
});

describe('production examples', () => {
  it.fails('do not suggest trusting the whole pod network', () => {
    for (const file of [
      'scripts/values.prod.env.example',
      'infra/k8s/lockbox-secrets.example.yaml',
    ]) {
      expect(readFileSync(join(REPO_ROOT, file), 'utf8')).not.toContain('10.42.0.0/16');
    }
  });
});
