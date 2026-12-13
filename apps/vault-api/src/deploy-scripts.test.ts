import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
  // Keeps lockbox-secrets as one file per key under live-secret/ and treats it as the cluster
  // does: apply drops only the keys an earlier apply wrote, a remove of a missing key fails,
  // and a resource that is not there is an error unless --ignore-not-found is given.
  kubectl: [
    '#!/usr/bin/env bash',
    'printf "kubectl %s\\n" "$*" >> "$STUB_DIR/calls.log"',
    'live="$STUB_DIR/live-secret"',
    'fail() { echo "kubectl stand-in: $1" >&2; exit 1; }',
    'absent() { case " $1 " in *" --ignore-not-found "*) exit 0 ;; esac; fail "not found"; }',
    'case " $* " in',
    '  *" get secret "*)',
    '    case "${STUB_GET_SECRET_FAIL:-}:$*" in',
    '      :*) ;;',
    '      keys:*"{{\\$k}}={{\\$v}}"*) ;;',
    '      *) fail "cannot reach the cluster" ;;',
    '    esac',
    '    if [ -n "${STUB_SECRET_LINES+set}" ]; then printf "%s" "$STUB_SECRET_LINES"; exit 0; fi',
    '    [ -n "$(ls -A "$live")" ] || absent "$*"',
    '    for file in "$live"/*; do',
    '      case "$*" in',
    '        *"{{\\$k}}={{\\$v}}"*)',
    '          printf "%s=%s\\n" "${file##*/}" "$(base64 < "$file" | tr -d "\\n")"',
    '          ;;',
    '        *) printf "%s\\n" "${file##*/}" ;;',
    '      esac',
    '    done',
    '    ;;',
    // Lists a pod that is not running, or one that is shutting down, first unless the caller
    // filters them out.
    '  *" get pods "*)',
    '    case "$*" in',
    '      *--field-selector=status.phase=Running*) ;;',
    '      *) printf "vault-api-pending\\n" ;;',
    '    esac',
    '    case "$*" in',
    '      *"{{if not .metadata.deletionTimestamp}}"*) ;;',
    '      *) printf "vault-api-terminating\\n" ;;',
    '    esac',
    '    printf "%s" "${STUB_PODS-vault-api-live\nvault-api-second\n}"',
    '    ;;',
    // STUB_LIVE_KMS unset: no vault-api Deployment. Empty: one that does not set LOCKBOX_KMS.
    '  *" get deploy "*)',
    '    [ -z "${STUB_GET_DEPLOY_FAIL:-}" ] || fail "cannot reach the cluster"',
    '    [ -n "${STUB_LIVE_KMS+set}" ] || absent "$*"',
    '    printf "deployment=vault-api\\nNODE_ENV=development\\n"',
    '    provider="${STUB_LIVE_PROVIDER-envelope}"',
    '    [ -z "$provider" ] || printf "LOCKBOX_VAULT_PROVIDER=%s\\n" "$provider"',
    '    [ -z "$STUB_LIVE_KMS" ] || printf "LOCKBOX_KMS=%s\\n" "$STUB_LIVE_KMS"',
    '    ;;',
    '  *" create "*) printf "created: %s\\n" "$*" ;;',
    '  *" apply -f - "*)',
    '    manifest="$(cat)"',
    '    printf "# apply -f -\\n%s\\n" "$manifest" >> "$STUB_DIR/applied.log"',
    '    case "$manifest" in *"kind: Secret"*) ;; *) exit 0 ;; esac',
    '    touch "$STUB_DIR/applied-keys"',
    '    while IFS= read -r key; do',
    '      case "$manifest" in *"  \\"$key\\": "*) ;; *) rm -f "$live/$key" ;; esac',
    '    done < "$STUB_DIR/applied-keys"',
    '    : > "$STUB_DIR/applied-keys"',
    '    entry="^  \\"([A-Za-z0-9_.-]+)\\": \\"([A-Za-z0-9+/=]*)\\"\\$"',
    '    data=""',
    '    while IFS= read -r line; do',
    '      if [ "$line" = "data:" ]; then data=1; continue; fi',
    '      [ -n "$data" ] || continue',
    '      [[ "$line" =~ $entry ]] || fail "data holds a line that is not \\"KEY\\": \\"base64\\""',
    '      printf "%s" "${BASH_REMATCH[2]}" | base64 --decode > "$live/${BASH_REMATCH[1]}" \\',
    '        || fail "data.${BASH_REMATCH[1]} is not base64"',
    '      printf "%s\\n" "${BASH_REMATCH[1]}" >> "$STUB_DIR/applied-keys"',
    '    done <<< "$manifest"',
    '    ;;',
    '  *" apply -k "*)',
    '    { printf "# apply -k\\n"; cat "${@: -1}/kustomization.yaml" "${@: -1}/config-hash.yaml"; } \\',
    '      >> "$STUB_DIR/applied.log" 2>/dev/null',
    '    [ -z "${STUB_APPLY_K_FAIL:-}" ] || fail "the workloads were refused"',
    '    ;;',
    '  *" patch secret "*)',
    '    args="$*"',
    '    key="${args##*/data/}"',
    '    key="${key%%\\"*}"',
    '    [ -f "$live/$key" ] || fail "the path /data/$key does not exist"',
    '    rm "$live/$key"',
    '    ;;',
    // STUB_ROLLOUT_FAIL names the Deployment whose rollout does not finish.
    '  *" rollout status "*)',
    '    case "$*" in',
    '      *"deploy/${STUB_ROLLOUT_FAIL:-none} "*) fail "timed out waiting for the condition" ;;',
    '    esac',
    '    ;;',
    // STUB_VERIFY_FAIL: "after-rollout" fails verify-keys only once the rollout was waited for.
    '  *" exec "*)',
    '    case " $* " in *" -i "*) cat > "$STUB_DIR/exec-stdin.log" ;; esac',
    '    case "$*" in *verify-keys*) ;; *) exit 0 ;; esac',
    '    cat "$STUB_DIR/verify-report"',
    '    case "${STUB_VERIFY_FAIL:-}" in',
    '      "") ;;',
    '      after-rollout)',
    '        ! grep -q "rollout status deploy/hosted-fields" "$STUB_DIR/calls.log" || exit 1',
    '        ;;',
    '      *) exit 1 ;;',
    '    esac',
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
    '  inspect)',
    '    repo="${ref%:*}"',
    '    repo="${repo#index.docker.io/}"',
    '    echo "${repo#docker.io/}@$digest"',
    '    ;;',
    'esac',
    'exit 0',
  ],
  kustomize: [
    '#!/usr/bin/env bash',
    'printf "kustomize %s\\n" "$*" >> "$STUB_DIR/calls.log"',
    '[ -z "${STUB_KUSTOMIZE_FAIL:-}" ] || exit 1',
    'printf "# pinned %s\\n" "$*" >> kustomization.yaml',
  ],
  // Nothing answers before the port-forward is up. The deploy starts that in the background.
  curl: [
    '#!/usr/bin/env bash',
    'printf "curl %s\\n" "$*" >> "$STUB_DIR/calls.log"',
    'for _ in $(seq 1 250); do',
    '  if grep -q " port-forward " "$STUB_DIR/calls.log"; then exit 0; fi',
    '  sleep 0.02',
    'done',
    'exit 7',
  ],
  // The real base64, unless a test makes decoding fail.
  base64: [
    '#!/usr/bin/env bash',
    'case "${STUB_DECODE_FAIL:-} $*" in',
    '  "1 --decode"|"1 -d") echo "base64: invalid input" >&2; exit 1 ;;',
    'esac',
    'PATH="${PATH#*:}"',
    'exec base64 "$@"',
  ],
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
  const temp = join(root, 'tmp');
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  mkdirSync(join(stub, 'bin'), { recursive: true });
  mkdirSync(join(stub, 'live-secret'));
  mkdirSync(temp);
  for (const name of ['deploy.sh', 'seed-tenant.sh']) {
    cpSync(join(REPO_ROOT, 'scripts', name), join(repo, 'scripts', name));
  }
  cpSync(join(REPO_ROOT, 'infra/k8s'), join(repo, 'infra/k8s'), { recursive: true });
  // As in the repository, the operator's values file is not a change to commit.
  cpSync(join(REPO_ROOT, '.gitignore'), join(repo, '.gitignore'));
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
    repo,
    overlay: (env: 'local' | 'prod') => join(repo, 'infra/k8s/overlays', env, 'kustomization.yaml'),
    hashPatch: (env: 'local' | 'prod') => join(repo, 'infra/k8s/overlays', env, 'config-hash.yaml'),
    /** Puts keys into the cluster's lockbox-secrets, as something other than an apply would. */
    liveSecret(values: Record<string, string>) {
      for (const [key, value] of Object.entries(values)) {
        writeFileSync(join(stub, 'live-secret', key), value);
      }
    },
    /** What the cluster's lockbox-secrets holds now. */
    secret(): Record<string, string> {
      const dir = join(stub, 'live-secret');
      return Object.fromEntries(
        readdirSync(dir).map((key) => [key, readFileSync(join(dir, key), 'utf8')]),
      );
    },
    /** The operator's scripts/values.<env>.env. */
    valuesFile(env: 'local' | 'prod', text: string) {
      writeFileSync(join(repo, 'scripts', `values.${env}.env`), text);
    },
    /** Temporary files a deploy left behind. */
    leftovers: () => readdirSync(temp),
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
          TMPDIR: temp,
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

const changedNothing = (calls: string) => !/ apply | patch |docker |kustomize /.test(calls);
const b64 = (value: string) => Buffer.from(value).toString('base64');

/** The data of the lockbox-secrets manifest a deploy applied, base64 as it was sent. */
function appliedSecret(applied: string): Record<string, string> {
  const manifest = applied.split(/^# apply .*$/m).find((doc) => doc.includes('kind: Secret'));
  return Object.fromEntries(
    [...(manifest ?? '').matchAll(/^ {2}"([^"]+)": "([^"]*)"$/gm)].map(
      ([, key = '', value = '']) => [key, value] as const,
    ),
  );
}

/** The config hash a deploy rolled the vault out with. */
const appliedHash = (applied: string) =>
  /lockbox\/config-hash: "([0-9a-f]{16})"/.exec(applied)?.[1];

/** The vault-api Deployment the cluster runs: its key custody. */
const RUNNING = {
  local: { STUB_LIVE_KMS: 'local' },
  transit: { STUB_LIVE_KMS: 'transit' },
} as const;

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
    expect(run.calls.indexOf('kubectl apply')).toBeGreaterThan(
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
      LOCKBOX_SESSION_SECRET: 'a-live-session-secret',
      LOCKBOX_KMS_SECRET: 'a-live-local-key',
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
    expect(run.output).toContain('Pods of the earlier release keep serving');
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
      box.liveSecret({ ...sameDatabase, ...held });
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
      deploy({ LOCKBOX_VAULT_PROVIDER: 'provider-backed' }, unset),
      deploy({ LOCKBOX_KMS: 'local' }, RUNNING.transit),
      deploy({}, { STUB_LIVE_KMS: '', STUB_LIVE_PROVIDER: 'provider-backed' }),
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
      LOCKBOX_SESSION_SECRET: 'a-live-session-secret\n\n',
    };
    box.liveSecret({ ...sameDatabase, ...carried });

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
    const databaseUrl = 'postgresql://vault:a-database-password@db.example.test:5432/lockbox';
    const held = {
      DATABASE_URL: databaseUrl,
      LOCKBOX_SESSION_SECRET: 'a-live-session-secret',
      LOCKBOX_KMS_SECRET: 'the-live-local-key',
    };
    const given = {
      DATABASE_URL: databaseUrl,
      REDIS_URL: 'rediss://:a-redis-password@cache.example.test:6379',
      LOCKBOX_TRANSIT_TOKEN: 'a-transit-token-that-must-stay-private',
    };
    const box = sandbox();
    box.liveSecret(held);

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
      box.liveSecret({ DATABASE_URL: VALUES[env].DATABASE_URL, ...unmanaged });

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
      LOCKBOX_SESSION_SECRET: 'a-live-session-secret',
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
  const sameDatabase = { DATABASE_URL: VALUES.prod.DATABASE_URL };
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
    box.liveSecret({ DATABASE_URL: 'postgresql://lockbox:pw@vault-postgres:5432/lockbox' });

    const refused = box.deploy('prod', RUNNING.transit);
    expect(refused.status).not.toBe(0);
    expect(refused.output).toContain('LOCKBOX_DATABASE_MOVED');
    expect(changedNothing(refused.calls)).toBe(true);

    const confirmed = box.deploy('prod', { ...RUNNING.transit, LOCKBOX_DATABASE_MOVED: 'true' });
    expect(confirmed.status).toBe(0);
    const verified = confirmed.calls.indexOf('vault-api-live -- node dist/admin.js verify-keys');
    expect(verified).toBeGreaterThan(confirmed.calls.indexOf('rollout status deploy/vault-api'));
  });

  it('stops when a stored card does not decrypt after the rollout', () => {
    const box = sandbox();
    box.liveSecret({ DATABASE_URL: 'postgresql://lockbox:pw@vault-postgres:5432/lockbox' });

    const run = box.deploy('prod', {
      ...RUNNING.transit,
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
    expect(run.calls.match(/node dist\/admin\.js verify-keys/g)).toHaveLength(2);
    expect(run.calls.lastIndexOf('node dist/admin.js verify-keys')).toBeGreaterThan(
      run.calls.indexOf('rollout status deploy/hosted-fields'),
    );

    box.liveSecret({ LOCKBOX_KMS_PREVIOUS_SECRET: 'the-old-key' });
    const unreadable = box.deploy('prod', { ...retire, STUB_VERIFY_FAIL: 'after-rollout' });
    expect(unreadable.status).not.toBe(0);
    expect(unreadable.output).toContain('verify-keys failed');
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
    for (const value of ['10.0.0.0/8:1', '255.255.255.255/32:65535', '::1/128:443', 'fd00::/8:1']) {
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
