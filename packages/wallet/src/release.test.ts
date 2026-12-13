/// <reference types="node" />
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { version } from '../package.json';

const root = new URL('../../../', import.meta.url);
const workflow = readFileSync(new URL('.github/workflows/release.yml', root), 'utf8');

describe('wallet release', () => {
  // Run the workflow's gate in isolation. Only the CI lookup is simulated.
  function check(tag: string, conclusion: string) {
    const gate = workflow.match(/id: gate\n[\s\S]*?run: \|\n((?: {10}.*\n)+)/)?.[1];
    if (!gate) throw new Error('Missing release gate');
    const gh = 'gh() { echo "$*" >&2; echo "$CI_RESULT"; }';
    return spawnSync('bash', ['-eo', 'pipefail', '-c', gh + '\n' + gate], {
      cwd: root,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        GITHUB_REF_NAME: tag,
        GITHUB_REPOSITORY: 'test/lockbox',
        GITHUB_SHA: 'abcd1234',
        CI_RESULT: conclusion,
      },
    });
  }

  it('requires a successful main push run of ci.yml on the exact tagged commit', () => {
    const result = check(`wallet-v${version}`, 'success');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain(
      'api repos/test/lockbox/actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=abcd1234&per_page=1',
    );
  });

  it.each(['wallet-v9.99.999', `wallet-v${version}-rc.1`, 'wallet-vlatest'])(
    'rejects a mismatched tag %s before querying CI',
    (tag) => {
      const result = check(tag, 'success');
      expect(result.status).toBe(1);
      expect(result.stderr).not.toContain('api repos/');
    },
  );

  it.each(['failure', 'cancelled', ''])('rejects a CI conclusion of "%s"', (conclusion) => {
    expect(check(`wallet-v${version}`, conclusion).status).toBe(1);
  });

  it.each([
    ['no review', [], 1],
    ['a rejection', [{ state: 'rejected', environments: [{ name: 'wallet-release' }] }], 1],
    ['an unrelated approval', [{ state: 'approved', environments: [{ name: 'staging' }] }], 1],
    ['wallet approval', [{ state: 'approved', environments: [{ name: 'wallet-release' }] }], 0],
  ] as const)('checks deployment review history with %s', (_label, reviews, expected) => {
    const gate = workflow.match(/id: approval\n[\s\S]*?run: \|\n((?: {10}.*\n)+)/)?.[1];
    if (!gate) throw new Error('Missing release approval check');
    const gh = 'gh() { echo "$*" >&2; echo "$REVIEWS"; }';
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', gh + '\n' + gate], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        GITHUB_REPOSITORY: 'test/lockbox',
        GITHUB_RUN_ID: '42',
        REVIEWS: JSON.stringify(reviews),
      },
    });
    expect(result.stderr).toContain('api repos/test/lockbox/actions/runs/42/approvals');
    expect(result.status).toBe(expected);
  });

  it('limits package write to publishing a verified artifact without checking out code', () => {
    const [build, publish] = workflow.split('\n  publish:\n');
    expect(build).not.toContain('packages: write');
    expect(build).toContain('persist-credentials: false');
    expect(build).toMatch(/id: gate[\s\S]*pnpm install/);
    expect(publish).toContain('needs: build');
    expect(publish).toContain('environment: wallet-release');
    expect(publish).toContain('packages: write');
    expect(publish).not.toContain('actions/checkout');
    expect(publish).toMatch(/sha256sum -c[\s\S]*npm publish .\/wallet.tgz --ignore-scripts/);
  });
});
