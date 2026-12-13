import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from './deploy-sandbox.js';
import { parseSeed } from './seed-input.js';

// What the examples an operator copies say next to a setting of the production deploy.

const values = readFileSync(join(REPO_ROOT, 'scripts/values.prod.env.example'), 'utf8');
const secrets = readFileSync(join(REPO_ROOT, 'infra/k8s/lockbox-secrets.example.yaml'), 'utf8');

/** The comment lines directly above the line that starts with `start`, as one text. */
function commentAbove(text: string, start: string): string {
  const lines = text.split('\n');
  const at = lines.findIndex((line) => line.startsWith(start));
  expect(at).toBeGreaterThan(0);
  const comment: string[] = [];
  for (let i = at - 1; i >= 0; i -= 1) {
    const line = (lines[i] ?? '').trim();
    if (!line.startsWith('#')) break;
    comment.unshift(line.replace(/^#\s*/, ''));
  }
  return comment.join(' ');
}

describe('the production examples and what they say next to a setting', () => {
  it('say what seed the vault takes and where a new key comes from', () => {
    const shown = /^# LOCKBOX_SEED='(.*)'$/m.exec(values)?.[1] ?? '';
    const comment = commentAbove(values, '# LOCKBOX_SEED=');
    expect(comment).toContain('tenantId is a UUID');
    expect(comment).toContain('each key has at least 32 characters');
    expect(comment).toContain('The vault refuses any other seed');
    expect(comment).toMatch(/issue-key\b/);

    // The line as it stands is a pattern, and the vault takes it once it is filled in so.
    expect(() => parseSeed(shown)).toThrow('tenantId must be a UUID');
    const filled = shown
      .replace('<uuid>', '00000000-0000-4000-8000-000000000001')
      .replace(/_\.\.\./g, `_${'k'.repeat(32)}`);
    expect(parseSeed(filled)).toHaveLength(1);
    expect(() => parseSeed(filled.replace('k'.repeat(32), 'k'.repeat(23)))).toThrow(
      'publicKey must be a string of at least 32 characters',
    );
  });

  it('say next to the database address what a private certificate authority needs', () => {
    for (const comment of [
      commentAbove(values, 'DATABASE_URL='),
      commentAbove(secrets, '  DATABASE_URL: '),
    ]) {
      expect(comment).toContain('private certificate authority');
      expect(comment).toContain('NODE_EXTRA_CA_CERTS');
      expect(comment).toContain('mounted into the vault pod');
      expect(comment).toContain('infra/k8s/README.md');
    }
  });
});
