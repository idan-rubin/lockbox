import { spawn, spawnSync } from 'node:child_process';
import {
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
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

// What the tests of scripts/deploy.sh share: stand-ins for docker, kubectl, kustomize and curl,
// and a throwaway copy of the scripts and manifests to run the deploy in. Nothing is built,
// pushed or applied.

export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
export const VAULT_DIGEST = `sha256:${'1'.repeat(64)}`;
export const FIELDS_DIGEST = `sha256:${'2'.repeat(64)}`;
export const NO_CARDS =
  '{"command":"verify-keys","total":0,"current":0,"previous":0,"unknown":0,"unreadable":0,"unknownKeyIds":[]}';

const TIMEOUT = [
  '#!/usr/bin/env bash',
  'printf "%s %s\\n" "${0##*/}" "$*" >> "$STUB_DIR/calls.log"',
  'case "${STUB_NO_TIMEOUT:-}" in',
  '  1|"${0##*/}") echo "${0##*/} stand-in: not on this machine" >&2; exit 127 ;;',
  'esac',
  'foreground=""',
  'if [ "$1" = --foreground ]; then',
  '  case "${STUB_TIMEOUT_PLAIN:-}" in',
  '    1|"${0##*/}") echo "${0##*/} stand-in: unrecognized option --foreground" >&2; exit 125 ;;',
  '  esac',
  '  foreground=1',
  '  shift',
  'fi',
  'if [ "$1" = -k ]; then shift 2; fi',
  'seconds="$1"',
  'shift',
  // The coreutils tool puts itself and the command in a process group of their own, where an
  // interrupt of the caller's group reaches neither. With --foreground both stay in the
  // caller's group: the tool ends the command and then ends by the interrupt itself.
  'if [ -n "$foreground" ]; then',
  '  trap \'kill "$child" 2>/dev/null; wait "$child" 2>/dev/null; trap - INT; kill -INT "$$"\' INT',
  'else',
  '  trap "" INT',
  'fi',
  '"$@" <&0 &',
  'child=$!',
  'end=$((SECONDS + seconds))',
  'while kill -0 "$child" 2>/dev/null; do',
  '  if [ "$SECONDS" -ge "$end" ]; then',
  '    kill "$child" 2>/dev/null',
  '    wait "$child" 2>/dev/null',
  '    exit 124',
  '  fi',
  '  sleep 0.05',
  'done',
  'wait "$child"',
];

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
    // STUB_CONTEXT is the current context of the kubeconfig. Empty: none is set.
    '  *" config current-context "*)',
    '    [ -n "${STUB_CONTEXT-prod-cluster}" ] || fail "current-context is not set"',
    '    printf "%s\\n" "${STUB_CONTEXT-prod-cluster}"',
    '    ;;',
    '  *" explain ingressroutes.spec.routes.observability.accessLogs --api-version=traefik.io/v1alpha1 "*)',
    '    [ -z "${STUB_OLD_TRAEFIK:-}" ] || fail "field not found"',
    '    ;;',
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
    // A drain must include pending and terminating pods.
    '  *" get pods "*" -o name "*)',
    '    [ -z "${STUB_DRAIN_GET_FAIL:-}" ] || fail "could not list all pods"',
    '    printf "%s" "${STUB_REMAINING_PODS:-}"',
    '    ;;',
    // For exec, list pending and terminating pods first unless the caller filters them out.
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
    '    printf "replicas=%s\\n" "${STUB_REPLICAS-2}"',
    // An earlier release has no session-format annotation on its pod template.
    '    format="${STUB_SESSION_FORMAT-kid-v1}"',
    '    [ -z "$format" ] || printf "sessionFormat=%s\\n" "$format"',
    '    metadata="${STUB_CARD_METADATA_FORMAT-vault-v1}"',
    '    [ -z "$metadata" ] || printf "cardMetadataFormat=%s\\n" "$metadata"',
    '    migrated="${STUB_METADATA_MIGRATED-vault-v1}"',
    '    [ -z "$migrated" ] || printf "metadataMigrated=%s\\n" "$migrated"',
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
    // STUB_EXEC_HOLD: the command in the pod says that it runs (exec-started) and goes on once
    // it is let go (exec-release).
    '    if [ -n "${STUB_EXEC_HOLD:-}" ]; then',
    '      : > "$STUB_DIR/exec-started"',
    '      for _ in $(seq 1 600); do',
    '        [ ! -e "$STUB_DIR/exec-release" ] || break',
    '        sleep 0.05',
    '      done',
    '    fi',
    // STUB_EXEC_HANG: the command in the pod does not return.
    '    [ -z "${STUB_EXEC_HANG:-}" ] || exec sleep 30',
    // STUB_EXEC_STATUS: the command in the pod ends with this status at once.
    '    [ -z "${STUB_EXEC_STATUS:-}" ] || exit "$STUB_EXEC_STATUS"',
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
    'if [ "$1" = push ] && [ -n "${STUB_ROTATED_SIGNER:-}" ]; then',
    '  printf "%s" "$STUB_ROTATED_SIGNER" > "$STUB_DIR/live-secret/LOCKBOX_SESSION_SECRET"',
    'fi',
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
  // Ends a command that runs longer than the given seconds with status 124, as coreutils
  // timeout does. STUB_NO_TIMEOUT names the tool that is not on this machine: timeout,
  // gtimeout (its name where coreutils is installed next to another userland), or 1 for both.
  // STUB_TIMEOUT_PLAIN names, the same way, the tool that is not the coreutils one and does not
  // know --foreground.
  timeout: TIMEOUT,
  gtimeout: TIMEOUT,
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

export const VALUES = {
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
    LOCKBOX_KUBE_CONTEXT: 'prod-cluster',
  },
} as const;

export type Values = Record<string, string | undefined>;

/** The datastores and signer in lockbox-secrets for a healthy vault. */
export const liveVault = (env: keyof typeof VALUES = 'prod') => ({
  DATABASE_URL: VALUES[env].DATABASE_URL,
  REDIS_URL: VALUES[env].REDIS_URL,
  LOCKBOX_SESSION_SECRET: 'a'.repeat(64),
});

const sandboxes: string[] = [];
/** Removes the sandboxes made so far. Each test file runs it after every test. */
export function cleanup() {
  for (const dir of sandboxes.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export function sandbox() {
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
      return run(['scripts/deploy.sh', env], { ...VALUES[env], ...extra });
    },
    /** Runs scripts/seed-tenant.sh by itself, as an embedding app does, with the seed on stdin. */
    seed(input: string, extra: Values = {}) {
      return run(['scripts/seed-tenant.sh'], extra, input);
    },
    /**
     * Runs the deploy in a process group of its own and interrupts that group, as Ctrl-C at a
     * terminal does, once a command runs in the vault pod. The command is then let go on.
     */
    async interrupted(env: 'local' | 'prod', extra: Values = {}) {
      clear();
      const child = spawn('bash', ['scripts/deploy.sh', env], {
        cwd: repo,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: environment({ ...VALUES[env], ...extra, STUB_EXEC_HOLD: '1' }),
      });
      let output = '';
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding('utf8');
        stream.on('data', (text: string) => (output += text));
      }
      const ended = new Promise<number | null>((resolve) => child.on('close', resolve));
      while (!existsSync(join(stub, 'exec-started')) && child.exitCode === null) await sleep(20);
      if (child.pid !== undefined && child.exitCode === null) process.kill(-child.pid, 'SIGINT');
      writeFileSync(join(stub, 'exec-release'), '');
      return { status: await ended, output, calls: read('calls.log') };
    },
  };

  function clear() {
    for (const log of [
      'calls.log',
      'applied.log',
      'exec-stdin.log',
      'exec-started',
      'exec-release',
    ]) {
      rmSync(join(stub, log), { force: true });
    }
  }

  function environment(values: Values) {
    return {
      PATH: `${join(stub, 'bin')}:${process.env.PATH ?? ''}`,
      HOME: root,
      TMPDIR: temp,
      STUB_DIR: stub,
      ...values,
    };
  }

  function run(script: string[], values: Values, input = '') {
    clear();
    const done = spawnSync('bash', script, {
      cwd: repo,
      encoding: 'utf8',
      input,
      env: environment(values),
    });
    return {
      status: done.status,
      output: `${done.stdout}${done.stderr}`,
      calls: read('calls.log'),
      applied: read('applied.log'),
      execStdin: read('exec-stdin.log'),
    };
  }
}

export const changedNothing = (calls: string) => !/ apply | patch |docker |kustomize /.test(calls);
export const b64 = (value: string) => Buffer.from(value).toString('base64');

/** The data of the lockbox-secrets manifest a deploy applied, base64 as it was sent. */
export function appliedSecret(applied: string): Record<string, string> {
  const manifest = applied.split(/^# apply .*$/m).find((doc) => doc.includes('kind: Secret'));
  return Object.fromEntries(
    [...(manifest ?? '').matchAll(/^ {2}"([^"]+)": "([^"]*)"$/gm)].map(
      ([, key = '', value = '']) => [key, value] as const,
    ),
  );
}

/** The config hash a deploy rolled the vault out with. */
export const appliedHash = (applied: string) =>
  /lockbox\/config-hash: "([0-9a-f]{16})"/.exec(applied)?.[1];

/** The vault-api Deployment the cluster runs: its key custody. */
export const RUNNING = {
  // The successful migration fixtures model a local vault the operator already stopped.
  local: { STUB_LIVE_KMS: 'local', STUB_REPLICAS: '0' },
  transit: { STUB_LIVE_KMS: 'transit' },
} as const;
