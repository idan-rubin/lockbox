import { afterEach, describe, expect, it } from 'vitest';
import {
  RUNNING,
  VALUES,
  appliedSecret,
  changedNothing,
  cleanup,
  sandbox,
} from './deploy-sandbox.js';

// What scripts/deploy.sh does with settings of lockbox-secrets that a deploy no longer sets,
// and with the retention periods among them: the vault deletes what is older than a period
// soon after it starts. Runs against the stand-ins of deploy-sandbox.ts.

afterEach(cleanup);

const ENVS = ['local', 'prod'] as const;

describe('deploy.sh and settings a deploy no longer sets', { timeout: 120_000 }, () => {
  it('names every key it removes from lockbox-secrets, and shows no value', () => {
    for (const env of ENVS) {
      const box = sandbox();
      const given = {
        LOCKBOX_REVEAL_DAILY_CAP: '500',
        LOCKBOX_MAX_CARDS_PER_USER: '3',
        LOCKBOX_SESSION_PREVIOUS_SECRET: 'p'.repeat(32),
      };

      const first = box.deploy(env, given);
      expect(first.status).toBe(0);
      expect(first.output).not.toContain('no longer sets');

      const run = box.deploy(env);
      expect(run.status).toBe(0);
      expect(run.output).toContain(
        'Removing the keys of lockbox-secrets that this deploy no longer sets: ' +
          'LOCKBOX_MAX_CARDS_PER_USER LOCKBOX_REVEAL_DAILY_CAP LOCKBOX_SESSION_PREVIOUS_SECRET\n',
      );
      expect(run.output).not.toContain(given.LOCKBOX_SESSION_PREVIOUS_SECRET);
      expect(Object.keys(box.secret()).filter((key) => key in given)).toEqual([]);

      expect(box.deploy(env).output).not.toContain('no longer sets');
    }
  });

  it('names a key that something other than a deploy put there, and a retired key', () => {
    const box = sandbox();
    box.liveSecret({
      DATABASE_URL: VALUES.prod.DATABASE_URL,
      LOCKBOX_TRANSIT_K8S_ROLE: 'a-role-set-by-hand',
      LOCKBOX_KMS_PREVIOUS_SECRET: 'the-old-key',
      LOCKBOX_KMS_PREVIOUS_KEY_ID: 'local-dev',
    });

    const run = box.deploy('prod', { ...RUNNING.transit, LOCKBOX_RETIRE_PREVIOUS_KEY: 'true' });

    expect(run.status).toBe(0);
    expect(run.output).toContain(
      'no longer sets: LOCKBOX_KMS_PREVIOUS_KEY_ID LOCKBOX_KMS_PREVIOUS_SECRET ' +
        'LOCKBOX_TRANSIT_K8S_ROLE\n',
    );
    expect(run.output).not.toContain('the-old-key');
    expect(run.output).not.toContain('a-role-set-by-hand');
    expect(Object.keys(box.secret()).filter((key) => /_KMS_|_K8S_/.test(key))).toEqual([]);
  });
});

describe('deploy.sh and the retention periods the cluster holds', { timeout: 120_000 }, () => {
  const held = (env: (typeof ENVS)[number]) => ({
    DATABASE_URL: VALUES[env].DATABASE_URL,
    LOCKBOX_RETENTION_DAYS: '180',
    LOCKBOX_AUDIT_RETENTION_DAYS: '2555',
  });
  const kept = { LOCKBOX_RETENTION_DAYS: '180', LOCKBOX_AUDIT_RETENTION_DAYS: '2555' };

  it('changes nothing when a deploy would lower a period without the operator saying so', () => {
    for (const env of ENVS) {
      const box = sandbox();
      box.liveSecret(held(env));
      const refused = (given: Record<string, string | undefined>, expected: string[]) => {
        const run = box.deploy(env, { ...RUNNING.transit, ...kept, ...given });
        expect({ env, given, status: run.status }).toEqual({ env, given, status: 1 });
        for (const text of expected) expect(run.output).toContain(text);
        expect(run.output).toContain('LOCKBOX_RETENTION_REDUCED=true');
        expect(changedNothing(run.calls)).toBe(true);
        expect(box.secret()).toEqual(held(env));
      };

      // The line is gone from the values file: the vault would go back to its default.
      refused({ LOCKBOX_AUDIT_RETENTION_DAYS: undefined }, [
        'LOCKBOX_AUDIT_RETENTION_DAYS would go down from 2555 days',
        "to 400 (the vault's default: this deploy does not set it)",
      ]);
      refused({ LOCKBOX_RETENTION_DAYS: undefined }, [
        'LOCKBOX_RETENTION_DAYS would go down from 180 days',
        "to 90 (the vault's default: this deploy does not set it)",
      ]);
      // A lower number in the values file.
      refused({ LOCKBOX_AUDIT_RETENTION_DAYS: '2554' }, [
        'LOCKBOX_AUDIT_RETENTION_DAYS would go down from 2555 days',
        'to 2554 (as this deploy sets it)',
      ]);
      refused({ LOCKBOX_RETENTION_DAYS: '30' }, [
        'LOCKBOX_RETENTION_DAYS would go down from 180 days',
        'to 30 (as this deploy sets it)',
      ]);
      // Anything but true is not the operator's word.
      refused({ LOCKBOX_RETENTION_DAYS: '30', LOCKBOX_RETENTION_REDUCED: 'yes' }, [
        'LOCKBOX_RETENTION_DAYS would go down from 180 days',
      ]);
    }
  });

  it('keeps or raises a period without a word from the operator', () => {
    for (const env of ENVS) {
      const box = sandbox();
      box.liveSecret(held(env));

      expect(box.deploy(env, { ...RUNNING.transit, ...kept }).status).toBe(0);
      expect(box.secret()).toMatchObject(kept);

      const raised = { LOCKBOX_RETENTION_DAYS: '181', LOCKBOX_AUDIT_RETENTION_DAYS: '3000' };
      expect(box.deploy(env, { ...RUNNING.transit, ...raised }).status).toBe(0);
      expect(box.secret()).toMatchObject(raised);

      // A period at or below the vault's default goes up, or stays, when it is no longer set.
      const low = sandbox();
      low.liveSecret({
        DATABASE_URL: VALUES[env].DATABASE_URL,
        LOCKBOX_RETENTION_DAYS: '60',
        LOCKBOX_AUDIT_RETENTION_DAYS: '400',
      });
      const run = low.deploy(env, RUNNING.transit);
      expect(run.status).toBe(0);
      expect(Object.keys(low.secret()).filter((key) => key.endsWith('_RETENTION_DAYS'))).toEqual(
        [],
      );
    }
  });

  it('lowers a period when the operator says so for this run, and keeps that word nowhere', () => {
    for (const env of ENVS) {
      const box = sandbox();
      box.liveSecret(held(env));

      const run = box.deploy(env, {
        ...RUNNING.transit,
        LOCKBOX_RETENTION_DAYS: '30',
        LOCKBOX_RETENTION_REDUCED: 'true',
      });

      expect(run.status).toBe(0);
      expect(box.secret()).toMatchObject({ LOCKBOX_RETENTION_DAYS: '30' });
      expect(Object.keys(box.secret())).not.toContain('LOCKBOX_AUDIT_RETENTION_DAYS');
      expect(run.output).toContain('no longer sets: LOCKBOX_AUDIT_RETENTION_DAYS\n');
      expect(Object.keys(box.secret())).not.toContain('LOCKBOX_RETENTION_REDUCED');
      expect(Object.keys(appliedSecret(run.applied))).not.toContain('LOCKBOX_RETENTION_REDUCED');
      expect(run.calls).not.toContain('LOCKBOX_RETENTION_REDUCED');
    }
  });

  it('does not take a period it cannot read for one that is not set', () => {
    const box = sandbox();
    const audit = { LOCKBOX_AUDIT_RETENTION_DAYS: '2555' };
    box.liveSecret(audit);

    const undecoded = box.deploy('local', { STUB_DECODE_FAIL: '1' });
    expect(undecoded.status).not.toBe(0);
    expect(undecoded.output).toContain(
      'could not decode LOCKBOX_AUDIT_RETENTION_DAYS of lockbox-secrets',
    );
    expect(changedNothing(undecoded.calls)).toBe(true);

    const unread = box.deploy('local', { STUB_GET_SECRET_FAIL: '1' });
    expect(unread.status).not.toBe(0);
    expect(unread.output).toContain('cannot reach the cluster');
    expect(changedNothing(unread.calls)).toBe(true);
    expect(box.secret()).toEqual(audit);

    // A newline at the end is not part of the number, as the vault reads it.
    box.liveSecret({ LOCKBOX_AUDIT_RETENTION_DAYS: '2555\n' });
    const counted = box.deploy('local');
    expect(counted.status).toBe(1);
    expect(counted.output).toContain('would go down from 2555 days');

    // What is no number of days cannot be compared, so it is not lowered unasked either.
    const unknown = { LOCKBOX_AUDIT_RETENTION_DAYS: 'seven years' };
    box.liveSecret(unknown);
    for (const given of [{}, { LOCKBOX_AUDIT_RETENTION_DAYS: '400' }]) {
      const run = box.deploy('local', given);
      expect(run.status).toBe(1);
      expect(run.output).toContain(
        'LOCKBOX_AUDIT_RETENTION_DAYS of lockbox-secrets is not a whole number of days',
      );
      expect(run.output).toContain('LOCKBOX_RETENTION_REDUCED=true');
      expect(run.output).not.toContain('seven years');
      expect(changedNothing(run.calls)).toBe(true);
      expect(box.secret()).toEqual(unknown);
    }
    expect(box.deploy('local', { LOCKBOX_RETENTION_REDUCED: 'true' }).status).toBe(0);
    expect(Object.keys(box.secret())).not.toContain('LOCKBOX_AUDIT_RETENTION_DAYS');
  });

  it("compares with the vault's default when a vault runs and the secret holds no period", () => {
    for (const env of ENVS) {
      const box = sandbox();
      box.liveSecret({ DATABASE_URL: VALUES[env].DATABASE_URL });

      const run = box.deploy(env, { ...RUNNING.transit, LOCKBOX_RETENTION_DAYS: '9' });
      expect({ env, status: run.status }).toEqual({ env, status: 1 });
      expect(run.output).toContain(
        "LOCKBOX_RETENTION_DAYS would go down from 90 days (the vault's default, which the " +
          'running vault uses) to 9 (as this deploy sets it)',
      );
      expect(changedNothing(run.calls)).toBe(true);

      const audit = box.deploy(env, { ...RUNNING.transit, LOCKBOX_AUDIT_RETENTION_DAYS: '365' });
      expect({ env, status: audit.status }).toEqual({ env, status: 1 });
      expect(audit.output).toContain('LOCKBOX_AUDIT_RETENTION_DAYS would go down from 400 days');

      const raised = { LOCKBOX_RETENTION_DAYS: '120', LOCKBOX_AUDIT_RETENTION_DAYS: '400' };
      expect(box.deploy(env, { ...RUNNING.transit, ...raised }).status).toBe(0);
    }
    const meant = sandbox();
    meant.liveSecret({ DATABASE_URL: VALUES.prod.DATABASE_URL });
    const given = { LOCKBOX_RETENTION_DAYS: '9', LOCKBOX_RETENTION_REDUCED: 'true' };
    expect(meant.deploy('prod', { ...RUNNING.transit, ...given }).status).toBe(0);
  });

  it('takes a period on a first deploy, when the cluster holds none', () => {
    for (const env of ENVS) {
      const box = sandbox();
      const given = { LOCKBOX_RETENTION_DAYS: '30', LOCKBOX_AUDIT_RETENTION_DAYS: '365' };

      expect(box.deploy(env, given).status).toBe(0);
      expect(box.secret()).toMatchObject(given);
    }
  });
});
