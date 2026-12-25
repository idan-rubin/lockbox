import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Reads the files that decide what the images, the compose stack and the local overlay run.
// Nothing is built or started. No YAML parser is installed here, so YAML is read by line.

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const read = (file: string) => readFileSync(join(REPO_ROOT, file), 'utf8');
const lines = (file: string) => read(file).split('\n');

/** The lines of the block that the line `header` opens: everything indented deeper than it. */
function block(text: string[], header: string): string[] {
  const start = text.findIndex((line) => line.trimEnd() === header);
  if (start === -1) throw new Error(`no line "${header}"`);
  const indent = header.length - header.trimStart().length;
  const rest = text.slice(start + 1);
  const end = rest.findIndex(
    (line) => line.trim() !== '' && line.length - line.trimStart().length <= indent,
  );
  return end === -1 ? rest : rest.slice(0, end);
}

describe('the Docker build context', () => {
  // Reads .dockerignore by Docker's rules, so that no build is needed: a pattern is matched
  // from the root of the context, `*` and `?` stay inside one path segment, `**` stands for any
  // number of directories, a directory that matches takes along what lies below it, and the
  // last line that matches decides. A line that starts with `!` takes a path back in.
  const rules = lines('.dockerignore')
    .filter((line) => !line.startsWith('#'))
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => {
      const takesBackIn = line.startsWith('!');
      const pattern = takesBackIn ? line.slice(1) : line;
      if (/[[\]\\]/.test(pattern)) throw new Error(`"${pattern}" needs a rule this test lacks`);
      const parts = pattern.split(/(\*\*\/?|\*|\?)/).filter((part) => part !== '');
      const source = parts.map((part, at) => {
        if (part.startsWith('**')) return at === parts.length - 1 ? '.*' : '(.*/)?';
        if (part === '*') return '[^/]*';
        if (part === '?') return '[^/]';
        return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      });
      return { line, takesBackIn, matches: new RegExp(`^${source.join('')}$`) };
    });
  const leftOut = (path: string) => {
    const segments = path.split('/');
    const withParents = segments.map((_, at) => segments.slice(0, at + 1).join('/'));
    return rules.reduce(
      (out, rule) =>
        withParents.some((each) => rule.matches.test(each)) ? !rule.takesBackIn : out,
      false,
    );
  };
  const context = (paths: string[]) => paths.filter((path) => !leftOut(path));

  it('leaves out env files at any depth, .envrc among them', () => {
    expect(
      context([
        '.env',
        '.env.local',
        '.envrc',
        'apps/vault-api/.env',
        'apps/vault-api/.env.production',
        'apps/vault-api/.envrc',
        'infra/k8s/overlays/local/.envrc',
        'apps/vault-api/src/config.ts',
        'apps/hosted-fields/src/vite-env.d.ts',
      ]),
    ).toEqual(['apps/vault-api/src/config.ts', 'apps/hosted-fields/src/vite-env.d.ts']);
  });

  it('leaves out every values file of the deploy script, whatever its ending', () => {
    expect(
      context([
        'scripts/values.prod.env',
        'scripts/values.local.env',
        'scripts/values.prod.env.bak',
        'scripts/values.prod.env~',
        'scripts/values.prod.env.example.bak',
        'scripts/values.staging',
        'scripts/.values.prod.env.swp',
        'scripts/deploy.sh',
        'scripts/seed-tenant.sh',
      ]),
    ).toEqual(['scripts/deploy.sh', 'scripts/seed-tenant.sh']);
  });

  it('takes back in the two example values files and nothing else', () => {
    const EXAMPLES = ['scripts/values.local.env.example', 'scripts/values.prod.env.example'];
    expect(rules.filter((rule) => rule.takesBackIn).map((rule) => rule.line)).toEqual(
      EXAMPLES.map((example) => `!${example}`),
    );
    expect(context(EXAMPLES)).toEqual(EXAMPLES);
  });

  it('leaves out the local tooling under scripts/internal', () => {
    expect(
      context([
        'scripts/internal',
        'scripts/internal/notes.txt',
        'scripts/internal/tools/run.sh',
        'packages/types/src/internal/index.ts',
      ]),
    ).toEqual(['packages/types/src/internal/index.ts']);
  });

  it('keeps the files the image builds read', () => {
    const read = [
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'packages/types/src/index.ts',
      'apps/vault-api/package.json',
      'apps/vault-api/src/index.ts',
      'apps/vault-api/drizzle/meta/_journal.json',
      'apps/hosted-fields/index.html',
      'apps/hosted-fields/src/main.ts',
      'apps/hosted-fields/nginx.conf',
      'apps/hosted-fields/nginx-headers.conf',
      'apps/hosted-fields/nginx-headers.sh',
      'apps/hosted-fields/start.sh',
    ];
    expect(context(read)).toEqual(read);
  });
});

describe('docker-compose.yml', () => {
  const compose = lines('docker-compose.yml');
  const published = (service: string) =>
    block(block(compose, `  ${service}:`), '    ports:').map((line) => line.trim());

  it('publishes Postgres and Redis on the loopback address only', () => {
    expect(published('postgres')).toEqual(["- '127.0.0.1:5432:5432'"]);
    expect(published('redis')).toEqual(["- '127.0.0.1:6379:6379'"]);
  });
});

describe('the hosted-fields web server', () => {
  const HEADERS = 'include /tmp/lockbox/headers.conf;';
  const directives = (text: string[]) =>
    text.map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#'));
  const server = block(lines('apps/hosted-fields/nginx.conf'), 'server {');
  const location = (path: string) => directives(block(server, `  location ${path} {`));
  const shared = () => directives(lines('apps/hosted-fields/nginx-headers.conf'));

  it('disables access logging for the entire server without location overrides', () => {
    expect(server.filter((line) => line.trim().startsWith('access_log '))).toEqual([
      '  access_log off;',
    ]);
  });

  it('keeps the headers of every response in one file, each sent with every status', () => {
    expect(shared()).toEqual(
      expect.arrayContaining([
        'add_header X-Content-Type-Options "nosniff" always;',
        'add_header Referrer-Policy "no-referrer" always;',
        'add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;',
        'add_header Strict-Transport-Security "max-age=31536000" always;',
        'add_header Cross-Origin-Opener-Policy "same-origin" always;',
      ]),
    );
    expect(
      shared().filter((line) => !/^add_header [A-Za-z-]+ "[^"]*" always;$/.test(line)),
    ).toEqual([]);
    expect(shared().filter((line) => line.includes(' Content-Security-Policy '))).toHaveLength(1);
    // The document is framed by other origins and its caching differs from the assets'.
    expect(
      shared().filter((line) => /Cross-Origin-Resource-Policy|Cache-Control/.test(line)),
    ).toEqual([]);
  });

  it('sends those headers from the server and from each location that adds its own', () => {
    const top = directives(server.filter((line) => /^ {2}\S/.test(line)));
    expect(top).toContain(HEADERS);
    expect(top).toContain('root /tmp/lockbox/html;');
    expect(top.filter((line) => line.startsWith('add_header '))).toEqual([]);
    expect(top.filter((line) => line.startsWith('location '))).toEqual([
      'location /assets/ {',
      'location / {',
    ]);
    expect(location('/assets/')[0]).toBe(HEADERS);
    expect(location('/')[0]).toBe(HEADERS);
  });

  it('never stores the document and lets the hashed assets be kept', () => {
    expect(location('/').slice(1)).toEqual([
      'add_header Cache-Control "no-store" always;',
      'try_files $uri $uri/ /index.html;',
    ]);
    // A missing asset is a 404, not the document. The caching header has no `always`, so that
    // 404 goes without it; nginx adds it once it has found the file.
    expect(location('/assets/').slice(1)).toEqual([
      'root /usr/share/nginx/html;',
      'add_header Cross-Origin-Resource-Policy "same-origin" always;',
      'add_header Cache-Control "public, max-age=31536000, immutable";',
      'try_files $uri =404;',
    ]);
  });

  it('accepts deployment defaults only after Vite has built the shared assets', () => {
    const dockerfile = read('apps/hosted-fields/Dockerfile');
    const runtime = dockerfile.indexOf(' AS runtime');
    expect(runtime).toBeGreaterThan(0);
    expect(directives(dockerfile.slice(0, runtime).split('\n')).join(' ')).not.toContain('VITE_');
    expect(dockerfile).toContain('ENTRYPOINT ["/bin/sh", "/etc/lockbox/start.sh", "/tmp/lockbox"]');
  });

  function start(dir: string, api: string, allowed: string) {
    return spawnSync(
      'sh',
      [join(REPO_ROOT, 'apps/hosted-fields/start.sh'), dir, 'sh', '-c', 'echo started'],
      {
        encoding: 'utf8',
        env: { PATH: process.env.PATH, VITE_VAULT_API_URL: api, VITE_ALLOWED_ORIGINS: allowed },
      },
    );
  }

  it('renders matching policy and form settings on every startup', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lockbox-fields-'));
    try {
      for (const [api, allowed] of [
        ['https://vault.example.org', 'https://shop.example.org,https://second.example.org:8443'],
        ['http://localhost:8080', 'http://localhost:3000'],
      ] as const) {
        const result = start(dir, api, allowed);
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toBe('started\n');
        const headers = readFileSync(join(dir, 'headers.conf'), 'utf8');
        expect(headers).toContain(
          `connect-src 'self' ${api}; frame-ancestors ${allowed.replaceAll(',', ' ')};`,
        );
        const html = readFileSync(join(dir, 'html/index.html'), 'utf8');
        expect(html).toBe(
          read('apps/hosted-fields/index.html')
            .replace('name="lockbox-api" content=""', `name="lockbox-api" content="${api}"`)
            .replace(
              'name="lockbox-origins" content=""',
              `name="lockbox-origins" content="${allowed}"`,
            ),
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to start without both valid origins, even with a previous configuration', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lockbox-fields-'));
    const api = 'https://vault.example.org';
    const checkout = 'https://shop.example.org';
    try {
      expect(start(dir, api, checkout).status).toBe(0);
      for (const [url, origins] of [
        ['', checkout],
        [api, ''],
        [`${api}/path`, checkout],
        [api, `${checkout},*`],
        [api, `${checkout}" onload="bad`],
      ] as const) {
        const result = start(dir, url, origins);
        expect(result.status).toBe(1);
        expect(result.stdout).toBe('');
        expect(result.stderr).toContain('VITE_');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the images', () => {
  /** The instructions of the stage that becomes the image: the lines after its FROM. */
  const runtime = (file: string) => {
    const dockerfile = lines(file);
    const from = dockerfile.findIndex((line) => /^FROM \S+ AS runtime$/.test(line));
    return dockerfile.slice(from + 1).join('\n');
  };
  const users = (stage: string) => [...stage.matchAll(/^USER (\S+)$/gm)].map((match) => match[1]);

  it('vault-api runs without a Node package manager, on current OS packages, as the node user', () => {
    const stage = runtime('apps/vault-api/Dockerfile');
    expect(stage).toMatch(/^RUN apt-get -o APT::Update::Error-Mode=any update \\$/m);
    expect(stage).toContain(' apt-get upgrade -y --no-install-recommends ');
    for (const tool of ['npm', 'npx', 'corepack', 'yarn']) {
      expect(stage).toContain(` /usr/local/bin/${tool} `);
    }
    expect(stage).toContain(' /usr/local/lib/node_modules ');
    expect(users(stage)).toEqual(['node']);
    expect(stage.trimEnd().split('\n').at(-1)).toBe('CMD ["node", "dist/index.js"]');
  });

  it('hosted-fields takes the current OS packages as root and runs as the unprivileged user', () => {
    const stage = runtime('apps/hosted-fields/Dockerfile');
    expect(stage).toMatch(/^RUN apk upgrade --no-cache$/m);
    expect(users(stage)).toEqual(['root', '101']);
    expect(stage.indexOf('RUN apk upgrade')).toBeLessThan(stage.indexOf('USER 101'));
  });
});

describe('the container release', () => {
  const workflow = lines('.github/workflows/containers.yml');
  const publish = block(workflow, '  publish:');
  const steps = block(publish, '    steps:');

  const authorization = '      - name: Require a fresh manual run by a repository administrator';

  it('requires matching service versions and release notes before building images', () => {
    const step = block(workflow, '      - name: Check both service versions');
    const check = block(step, '        run: |').join('\n');
    const dir = mkdtempSync(join(tmpdir(), 'lockbox-version-'));
    try {
      const output = join(dir, 'output');
      const result = spawnSync('bash', ['-eo', 'pipefail', '-c', check], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: { PATH: process.env.PATH, GITHUB_OUTPUT: output },
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(readFileSync(output, 'utf8').trim()).toMatch(/^version=\d+\.\d+\.\d+$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gates the only write job before checking out or publishing code', () => {
    expect(workflow.filter((line) => line.endsWith(': write'))).toEqual([
      '      contents: write',
      '      packages: write',
    ]);
    const triggers = block(workflow, 'on:').filter((line) => /^ {2}\S/.test(line));
    expect(triggers).toEqual(['  pull_request:', '  workflow_dispatch:']);
    expect(publish).toContain(
      "    if: github.event_name == 'workflow_dispatch' && github.ref_type == 'tag'",
    );
    expect(publish).toContain('    environment: container-release');
    expect(publish).toContain('    needs: [version, package]');
    expect(publish).toContain('      contents: write');
    expect(publish).toContain('      packages: write');
    expect(steps.find((line) => line.startsWith('      - '))).toBe(authorization);
    expect(steps).toContain('        run: bash scripts/publish-images.sh');
  });

  it.each([
    ['admin', 0],
    ['write', 1],
    ['read', 1],
    ['none', 1],
    ['', 1],
  ] as const)(
    'checks the manual publisher’s repository permission (%s)',
    (permission, expected) => {
      const result = checkPublisher('1', permission);
      expect(result.stderr).toContain(
        'api repos/test/lockbox/collaborators/publisher/permission --jq .permission',
      );
      expect(result.status, result.stderr).toBe(expected);
    },
  );

  it('rejects a rerun before checking permissions, even when only publish is retried', () => {
    const result = checkPublisher('2', 'admin');
    expect(result.status).toBe(1);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('Start a new manual run');
  });

  function checkPublisher(attempt: string, permission: string) {
    const gate = block(block(steps, authorization), '        run: |').join('\n');
    const gh = 'gh() { echo "$*" >&2; echo "$PERMISSION"; }';
    return spawnSync('bash', ['-eo', 'pipefail', '-c', gh + '\n' + gate], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        GITHUB_REPOSITORY: 'test/lockbox',
        GITHUB_RUN_ATTEMPT: attempt,
        GITHUB_ACTOR: 'publisher',
        PERMISSION: permission,
      },
    });
  }

  it.each([
    ['refs/heads/v1.2.3', 'success', 1],
    ['refs/tags/v1.2.4', 'success', 1],
    ['refs/tags/v1.2.3', 'failure', 1],
    ['refs/tags/v1.2.3', 'success', 0],
  ] as const)('checks a fresh run for %s with main CI %s', (ref, ci, expected) => {
    const step = block(
      workflow,
      '      - name: Require a matching tag and successful main CI for this commit',
    );
    expect(step).toContain("        if: github.event_name == 'workflow_dispatch'");
    const check = block(step, '        run: |').join('\n');
    const gh = 'gh() { echo "$*" >&2; echo "$CONCLUSION"; }';
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', gh + '\n' + check], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        GITHUB_REPOSITORY: 'test/lockbox',
        GITHUB_REF: ref,
        GITHUB_SHA: 'abc123',
        VERSION: '1.2.3',
        CONCLUSION: ci,
      },
    });
    expect(result.status, result.stderr).toBe(expected);
    if (expected === 0) expect(result.stderr).toContain('branch=main&event=push&head_sha=abc123');
  });

  it.each([
    ['push', 'refs/tags/v1.2.3', '1', 1],
    ['pull_request', 'refs/tags/v1.2.3', '1', 1],
    ['workflow_dispatch', 'refs/heads/v1.2.3', '1', 1],
    ['workflow_dispatch', 'refs/tags/v1.2.3', '2', 1],
    ['workflow_dispatch', 'refs/tags/v1.2.3', '1', 0],
  ] as const)(
    'checks the publish script for %s on %s attempt %s',
    (event, ref, attempt, expected) => {
      const dir = mkdtempSync(join(tmpdir(), 'lockbox-publish-'));
      try {
        const result = spawnSync('bash', ['-c', 'gh() { echo "$*"; exit 0; }\nsource "$SCRIPT"'], {
          cwd: dir,
          encoding: 'utf8',
          env: {
            PATH: process.env.PATH,
            SCRIPT: join(REPO_ROOT, 'scripts/publish-images.sh'),
            VERSION: '1.2.3',
            IMAGE_ROOT: 'ghcr.io/test/lockbox',
            GITHUB_REPOSITORY: 'test/lockbox',
            GITHUB_SHA: 'abc123',
            GITHUB_RUN_ID: '42',
            GITHUB_EVENT_NAME: event,
            GITHUB_REF: ref,
            GITHUB_RUN_ATTEMPT: attempt,
          },
        });
        expect(result.status, result.stderr).toBe(expected);
        if (expected === 0) expect(result.stdout).toContain('run download 42');
        else expect(result.stdout).toBe('');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe('the image scan in CI', () => {
  const steps = block(block(lines('.github/workflows/ci.yml'), '  image-scan:'), '    steps:');
  const step = (name: string) => block(steps, `      - name: ${name}`);
  const settings = (text: string[]) => text.map((line) => line.trim());

  it('fails the job on a high or critical issue that has a fix', () => {
    expect(settings(block(step('Trivy image scan'), '        with:'))).toEqual([
      'image-ref: lockbox/${{ matrix.name }}:ci',
      'format: table',
      "exit-code: '1'",
      'ignore-unfixed: true',
      'severity: HIGH,CRITICAL',
      'vuln-type: os,library',
    ]);
  });

  it('still writes and uploads the SBOM of an image the scan refused', () => {
    expect(settings(step('Generate SBOM (CycloneDX)'))).toContain('if: always()');
    expect(settings(step('Upload SBOM artifact'))).toContain('if: always()');
  });
});

describe('Dependabot', () => {
  const config = lines('.github/dependabot.yml');
  const watched = config
    .map((line, at) => ({ line, next: config[at + 1] ?? '' }))
    .filter(({ line }) => line.startsWith('  - package-ecosystem: '))
    .map(({ line, next }) => `${line.split(': ')[1]} ${next.trim()}`);

  it('watches the images of the compose stack and of the local overlay', () => {
    expect(watched).toEqual(
      expect.arrayContaining([
        'docker directory: /apps/vault-api',
        'docker directory: /apps/hosted-fields',
        'docker-compose directory: /',
        'docker directory: /infra/k8s/overlays/local',
      ]),
    );
  });
});

describe('Kubernetes workload identities', () => {
  const docs = read('infra/k8s/base/workloads.yaml').split(/^---$/m);
  const resource = (kind: string, name: string) =>
    docs.find((doc) =>
      doc.includes(`kind: ${kind}\nmetadata:\n  name: ${name}\n  namespace: lockbox\n`),
    );

  it('reserves the Transit service account for the vault and leaves hosted fields without a token', () => {
    expect(resource('ServiceAccount', 'vault-api')).toBeDefined();
    expect(resource('Deployment', 'vault-api')).toContain('      serviceAccountName: vault-api\n');
    const fields = resource('Deployment', 'hosted-fields');
    expect(fields).toContain('      automountServiceAccountToken: false\n');
    expect(fields).not.toContain('serviceAccountName: vault-api');
  });
});

describe('the datastores of the local overlay', () => {
  const documents = read('infra/k8s/overlays/local/datastores.yaml').split(/^---$/m);
  const deployment = (name: string) => {
    const found = documents.find(
      (document) => document.includes('kind: Deployment') && document.includes(`name: ${name}\n`),
    );
    if (found === undefined) throw new Error(`no Deployment ${name}`);
    return found.split('\n');
  };
  const settings = (text: string[]) =>
    text.map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#'));

  // The user and group are the ones the image creates for its server.
  const DATASTORES = [
    {
      name: 'vault-postgres',
      image: /^image: postgres:19-alpine@sha256:[0-9a-f]{64}$/,
      user: 70,
      group: 70,
      writable: ['/var/lib/postgresql/data', '/var/run/postgresql'],
    },
    {
      name: 'vault-redis',
      image: /^image: redis:8-alpine@sha256:[0-9a-f]{64}$/,
      user: 999,
      group: 1000,
      writable: ['/data'],
    },
  ];

  it('are pinned by digest', () => {
    for (const { name, image } of DATASTORES) {
      const images = settings(deployment(name)).filter((line) => line.startsWith('image: '));
      expect(images).toHaveLength(1);
      expect(images[0]).toMatch(image);
    }
  });

  it('keeps PGDATA inside the writable PostgreSQL data volume', () => {
    const env = settings(block(deployment('vault-postgres'), '          env:'));
    expect(env.filter((line) => /\bPGDATA\b/.test(line))).toEqual([
      '- { name: PGDATA, value: /var/lib/postgresql/data/pgdata }',
    ]);
  });

  it('run as the unprivileged user of their image, with the restrictions of the vault pods', () => {
    for (const { name, user, group } of DATASTORES) {
      const pod = deployment(name);
      expect(settings(block(pod, '      securityContext:'))).toEqual([
        'runAsNonRoot: true',
        `runAsUser: ${user}`,
        `runAsGroup: ${group}`,
        'seccompProfile:',
        'type: RuntimeDefault',
      ]);
      expect(settings(block(pod, '          securityContext:'))).toEqual([
        'allowPrivilegeEscalation: false',
        'readOnlyRootFilesystem: true',
        'capabilities:',
        'drop: [ALL]',
        'seccompProfile:',
        'type: RuntimeDefault',
      ]);
    }
  });

  it('get an emptyDir for each path their server writes to', () => {
    for (const { name, writable } of DATASTORES) {
      const pod = deployment(name);
      const mounts = settings(block(pod, '          volumeMounts:')).map((line) => {
        const mount = /^- \{ name: (\S+), mountPath: (\S+) \}$/.exec(line);
        if (mount === null) throw new Error(`unexpected mount "${line}"`);
        return { volume: mount[1], path: mount[2] };
      });
      expect(mounts.map((mount) => mount.path)).toEqual(writable);
      expect(settings(block(pod, '      volumes:'))).toEqual(
        mounts.map((mount) => `- { name: ${mount.volume}, emptyDir: {} }`),
      );
    }
  });
});
