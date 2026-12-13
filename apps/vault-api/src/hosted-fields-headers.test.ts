import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Runs apps/hosted-fields/nginx-headers.sh as the hosted-fields image build runs it: the two
// build arguments in the environment, the header file as its argument. No image is built.

const HOSTED_FIELDS = fileURLToPath(new URL('../../hosted-fields/', import.meta.url));
const SCRIPT = join(HOSTED_FIELDS, 'nginx-headers.sh');
const TEMPLATE = join(HOSTED_FIELDS, 'nginx-headers.conf');
const POLICY_LINE = /^add_header Content-Security-Policy "([^"]*)" always;$/m;

const VAULT = 'https://vault.example.test';
const APP = 'https://app.example.test';

function render(values: { vault?: string; allowed?: string }, template = TEMPLATE) {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '' };
  if (values.vault !== undefined) env.VITE_VAULT_API_URL = values.vault;
  if (values.allowed !== undefined) env.VITE_ALLOWED_ORIGINS = values.allowed;
  const done = spawnSync('sh', [SCRIPT, template], { encoding: 'utf8', env });
  return { status: done.status, rendered: done.stdout, message: done.stderr };
}

/** The policy of a rendered header file, with the two values the build fills in. */
function policy(values: { vault: string; allowed: string }) {
  const done = render(values);
  expect(done.message).toBe('');
  expect(done.status).toBe(0);
  const directives = (POLICY_LINE.exec(done.rendered)?.[1] ?? '').split('; ');
  return {
    connect: directives.find((directive) => directive.startsWith('connect-src ')),
    ancestors: directives.find((directive) => directive.startsWith('frame-ancestors ')),
  };
}

// Each of these would add a directive, end the header, widen the policy or name no origin.
const NOT_AN_ORIGIN = [
  '',
  ' ',
  '*',
  'https://*',
  'https://*.example.test',
  "'self'",
  "'unsafe-inline'",
  'none',
  'data:',
  'https:',
  'https://',
  'app.example.test',
  '//app.example.test',
  'ftp://app.example.test',
  'http://app.example.test',
  'http://localhost.example.test',
  'https://app.example.test/',
  'https://app.example.test/fields',
  'https://app.example.test?x=1',
  'https://app.example.test#x',
  'https://user@app.example.test',
  'https://app.example.test:',
  'https://app.example.test:0',
  'https://app.example.test:080',
  'https://app.example.test:65536',
  'https://app.example.test:443:443',
  'https://app.example.test:44a',
  'https://App.example.test',
  'https://app..example.test',
  'https://.app.example.test',
  'https://app.example.test.',
  'https://-app.example.test',
  'https://app-.example.test',
  'https://app_one.example.test',
  'https://[::1]',
  "https://app.example.test; script-src 'unsafe-inline'",
  'https://app.example.test;',
  'https://app.example.test" always; add_header X-Added "1',
  "https://app.example.test'",
  'https://app.example.test\nadd_header X-Added "1" always;',
  'https://app.example.test\n',
  'https://app.example.test\thttps://other.example.test',
  'https://app.example.test\\',
  'https://app.example.test#',
  'https://app.example.test&',
  'https://app.example.test$(id)',
  'https://app.example.test`id`',
  'https://app.example.test,,https://other.example.test',
  ',https://app.example.test',
];

describe('nginx-headers.sh', () => {
  it('fills the vault origin and the embedding origins into the policy and nothing else', () => {
    const template = readFileSync(TEMPLATE, 'utf8');
    const done = render({ vault: VAULT, allowed: `${APP},https://www.example.test` });

    expect(done.message).toBe('');
    expect(done.status).toBe(0);
    const shipped = POLICY_LINE.exec(template)?.[1];
    expect(shipped).toContain("connect-src 'self' https://api.lockbox.example; ");
    expect(shipped).toContain('frame-ancestors https://app.example; ');
    const filled = (shipped ?? '')
      .replace('https://api.lockbox.example', VAULT)
      .replace('https://app.example', `${APP} https://www.example.test`);
    expect(done.rendered).toBe(template.replace(shipped ?? '', filled));
  });

  it('takes the embedding origins separated by one comma each', () => {
    const second = 'https://www.example.test:8443';
    const third = 'https://shop.example.test';
    expect(policy({ vault: VAULT, allowed: `${APP},${second},${third}` }).ancestors).toBe(
      `frame-ancestors ${APP} ${second} ${third}`,
    );
  });

  // The fields and the vault split the same value on commas only.
  it('stops on white space in the embedding origins, between two of them or at either end', () => {
    const second = 'https://www.example.test:8443';
    for (const allowed of [
      `${APP} ${second}`,
      `${APP}, ${second}`,
      `${APP} ,${second}`,
      `${APP}  ${second}`,
      `${APP}\t${second}`,
      `${APP},\t${second}`,
      `${APP}\n${second}`,
      `${APP}\r\n`,
      ` ${APP}`,
      `${APP} `,
    ]) {
      const done = render({ vault: VAULT, allowed });
      expect({ allowed, status: done.status, rendered: done.rendered }).toEqual({
        allowed,
        status: 1,
        rendered: '',
      });
      // The message names the build argument and never repeats its value.
      expect(done.message).toBe(
        'nginx-headers.sh: VITE_ALLOWED_ORIGINS holds white space. ' +
          'Put one comma between two origins and nothing else.\n',
      );
    }
  });

  it('takes the local origins of a local build over http', () => {
    for (const [vault, allowed] of [
      ['http://localhost:8080', 'http://localhost:3000'],
      ['http://127.0.0.1:8080', 'http://127.0.0.1:3000,http://localhost'],
      ['https://10.0.0.5:8443', 'https://localhost:65535'],
    ] as const) {
      expect(policy({ vault, allowed })).toEqual({
        connect: `connect-src 'self' ${vault}`,
        ancestors: `frame-ancestors ${allowed.replace(',', ' ')}`,
      });
    }
  });

  it('stops on embedding origins that are not a list of plain origins', () => {
    for (const allowed of NOT_AN_ORIGIN) {
      const done = render({ vault: VAULT, allowed });
      expect({ allowed, status: done.status, rendered: done.rendered }).toEqual({
        allowed,
        status: 1,
        rendered: '',
      });
      expect(done.message).toContain('VITE_ALLOWED_ORIGINS');
    }
  });

  it('stops on a vault address that is not one plain origin', () => {
    const several = [`${VAULT} https://other.example.test`, `${VAULT},https://other.example.test`];
    for (const vault of [...NOT_AN_ORIGIN, ...several]) {
      const done = render({ vault, allowed: APP });
      expect({ vault, status: done.status, rendered: done.rendered }).toEqual({
        vault,
        status: 1,
        rendered: '',
      });
      expect(done.message).toContain('VITE_VAULT_API_URL');
    }
  });

  it('stops when a build argument is not set', () => {
    for (const values of [{ vault: VAULT }, { allowed: APP }, {}]) {
      const done = render(values);
      expect(done.status).not.toBe(0);
      expect(done.rendered).toBe('');
      expect(done.message).toMatch(/VITE_(VAULT_API_URL|ALLOWED_ORIGINS)/);
    }
  });

  it('stops on a file that does not hold the one policy line it fills in', () => {
    const shipped = readFileSync(TEMPLATE, 'utf8');
    const line = POLICY_LINE.exec(shipped)?.[0] ?? '';
    const dir = mkdtempSync(join(tmpdir(), 'lockbox-headers-'));
    try {
      const other = {
        'no policy line': shipped.replace(line, ''),
        'two policy lines': `${shipped}${line}\n`,
        'no vault origin to fill in': shipped.replace(' https://api.lockbox.example;', ';'),
        'no embedding origins to fill in': shipped.replace('https://app.example;', "'none';"),
      };
      for (const [name, content] of Object.entries(other)) {
        const file = join(dir, 'nginx-headers.conf');
        writeFileSync(file, content);
        const done = render({ vault: VAULT, allowed: APP }, file);
        expect({ name, status: done.status, rendered: done.rendered }).toEqual({
          name,
          status: 1,
          rendered: '',
        });
        expect(done.message).toContain('Content-Security-Policy');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
