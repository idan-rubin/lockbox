import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { type AuditStore, InMemoryAuditStore } from '../audit/store.js';
import { InMemoryStore } from '../store/memory.js';
import type { AdminChange, AdminChangeResult, ApiKeyRecord } from '../store/types.js';
import { FailingAuditStore, makeClock } from '../test-helpers.js';
import { type KeyCommandInput, runKeyCommand } from './keys.js';

type StoreCall = 'revokeApiKey' | 'setApiKeyExpiry' | 'findApiKeyById';

const HOUR_MS = 3_600_000;
const BOUND_VALUE = 'a-value-bound-to-the-statement';

/** A failed statement as the query layer reports it, with the statement and its values. */
function statementFailure(): Error {
  const cause = Object.assign(new Error('canceling statement due to statement timeout'), {
    code: '57014',
    severity: 'ERROR',
  });
  return Object.assign(new Error(`Failed query: update "api_keys"\nparams: ${BOUND_VALUE}`), {
    query: 'update "api_keys"',
    params: [BOUND_VALUE],
    cause,
  });
}

/** A memory store in which a chosen call fails, after a number of its calls went through. */
class FaultyStore extends InMemoryStore {
  private readonly faults = new Map<StoreCall, number>();

  failOn(call: StoreCall, after = 0): void {
    this.faults.set(call, after);
  }

  private refuses(call: StoreCall): boolean {
    const left = this.faults.get(call);
    if (left === undefined) return false;
    if (left > 0) this.faults.set(call, left - 1);
    return left === 0;
  }

  override revokeApiKey(id: string, at: Date): Promise<boolean> {
    if (this.refuses('revokeApiKey')) return Promise.reject(statementFailure());
    return super.revokeApiKey(id, at);
  }

  override applyAdminChange(change: AdminChange, at: Date): Promise<AdminChangeResult> {
    if (change.event === 'api_key_revoked' && this.refuses('revokeApiKey')) {
      return Promise.reject(statementFailure());
    }
    return super.applyAdminChange(change, at);
  }

  override setApiKeyExpiry(id: string, at: Date): Promise<boolean> {
    if (this.refuses('setApiKeyExpiry')) return Promise.reject(statementFailure());
    return super.setApiKeyExpiry(id, at);
  }

  override findApiKeyById(id: string): Promise<ApiKeyRecord | null> {
    if (this.refuses('findApiKeyById')) return Promise.reject(statementFailure());
    return super.findApiKeyById(id);
  }
}

const firstLine = (text: string) => text.split('\n')[0];

function harness(audit: AuditStore = new InMemoryAuditStore()) {
  const store = new FaultyStore();
  const clock = makeClock();
  const tenantId = randomUUID();
  const run = async (input: KeyCommandInput) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runKeyCommand(input, {
      store,
      audit,
      now: clock.now,
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });
    // What it says about a failure never holds a key, a hash, or a statement and its values.
    const said = err.join('\n');
    expect(said).not.toMatch(/sk_(live|test)_/);
    expect(said).not.toContain(BOUND_VALUE);
    expect(said).not.toContain('api_keys');
    for (const key of await store.listApiKeys(tenantId)) {
      expect(said).not.toContain(key.keyHash);
    }
    return { code, out, err: err.map(firstLine) };
  };
  const issue = () =>
    run({ command: 'issue-key', tenantId, name: null, mode: 'test', allowedCidrs: null });
  return { store, audit, clock, tenantId, run, issue };
}

/** A tenant with one stored secret key, and rotate-key run for that key 90 minutes later. */
async function rotation(
  options: { audit?: AuditStore; oldKeyEndsInHours?: number; overlapHours?: number } = {},
) {
  const made = harness(options.audit);
  const { store, clock, tenantId } = made;
  const oldKeyId = randomUUID();
  const oldKeyEnd =
    options.oldKeyEndsInHours === undefined
      ? null
      : new Date(clock.now().getTime() + options.oldKeyEndsInHours * HOUR_MS);
  await store.insertApiKey({
    id: oldKeyId,
    tenantId,
    kind: 'secret',
    keyHash: 'the-hash-of-the-old-key',
    mode: 'test',
    createdAt: clock.now(),
    expiresAt: oldKeyEnd,
  });
  clock.advanceMinutes(90);
  const rotate = () =>
    made.run({
      command: 'rotate-key',
      keyId: oldKeyId,
      overlapHours: options.overlapHours ?? 24,
    });
  /** The old key and the new one, as they are stored after the command. */
  const keys = async () => {
    const stored = await store.listApiKeys(tenantId);
    const fresh = stored.find((key) => key.id !== oldKeyId);
    if (!fresh || stored.length !== 2) throw new Error('expected the old key and one new key');
    return { old: stored.find((key) => key.id === oldKeyId), fresh };
  };
  const unchanged = { id: oldKeyId, revokedAt: null, expiresAt: oldKeyEnd };
  return { ...made, oldKeyId, rotate, keys, unchanged };
}

function events(audit: AuditStore): Array<[string, string | null | undefined]> {
  if (!(audit instanceof InMemoryAuditStore)) throw new Error('not an in-memory audit store');
  return audit.events.map((e) => [e.event, e.reason]);
}

describe('issue-key, when a statement fails after the new key is stored', () => {
  it('says that the key is still active and how to revoke it when it cannot be revoked either', async () => {
    const { store, tenantId, issue } = harness(new FailingAuditStore());
    store.failOn('revokeApiKey');

    const { code, out, err } = await issue();

    const [stored] = await store.listApiKeys(tenantId);
    expect({ code, out }).toEqual({ code: 1, out: [] });
    expect(stored).toMatchObject({ kind: 'secret', revokedAt: null });
    expect(err).toEqual([
      'issue-key: the audit record could not be written, and the new key could not be ' +
        `revoked: key ${stored?.id} is still active and is not shown; ` +
        `run: revoke-key --key-id ${stored?.id}`,
      'Error: audit store unavailable',
      'Error: database error 57014',
    ]);
  });
});

describe('rotate-key, when a statement fails after the new key is stored', () => {
  it('says that the new key is still active when the audit record and the revocation both fail', async () => {
    const failing = new FailingAuditStore();
    const { store, oldKeyId, rotate, keys, unchanged } = await rotation({ audit: failing });
    store.failOn('revokeApiKey');

    const { code, out, err } = await rotate();

    const { old, fresh } = await keys();
    expect({ code, out }).toEqual({ code: 1, out: [] });
    expect(old).toMatchObject(unchanged);
    expect(fresh.revokedAt).toBeNull();
    expect(err).toEqual([
      'rotate-key: the audit record could not be written, and the new key could not be ' +
        `revoked: key ${fresh.id} is still active and is not shown, and key ${oldKeyId} is ` +
        `unchanged; run: revoke-key --key-id ${fresh.id}`,
      'Error: audit store unavailable',
      'Error: database error 57014',
    ]);
  });

  it('revokes the new key, records it and leaves the old key as it was when its end cannot be set', async () => {
    const { store, audit, clock, oldKeyId, rotate, keys, unchanged } = await rotation();
    store.failOn('setApiKeyExpiry');

    const { code, out, err } = await rotate();

    const { old, fresh } = await keys();
    expect({ code, out }).toEqual({ code: 1, out: [] });
    expect(old).toMatchObject(unchanged);
    expect(fresh.revokedAt).toEqual(clock.now());
    expect(err).toEqual([
      `rotate-key: the end of key ${oldKeyId} could not be set; the new key was revoked and ` +
        `is not shown, and key ${oldKeyId} is unchanged`,
      'Error: database error 57014',
    ]);
    expect(events(audit)).toEqual([
      ['api_key_rotated', `old=${oldKeyId},new=${fresh.id}`],
      ['api_key_revoked', `key=${fresh.id}`],
    ]);
  });

  it('says so when the revocation of the new key cannot be recorded', async () => {
    const failing = new FailingAuditStore((event) => event === 'api_key_revoked');
    const { store, clock, oldKeyId, rotate, keys } = await rotation({ audit: failing });
    store.failOn('setApiKeyExpiry');

    const { code, out, err } = await rotate();

    const { fresh } = await keys();
    expect({ code, out }).toEqual({ code: 1, out: [] });
    expect(fresh.revokedAt).toEqual(clock.now());
    expect(err).toEqual([
      `rotate-key: the end of key ${oldKeyId} could not be set; the new key was revoked and ` +
        `is not shown, and key ${oldKeyId} is unchanged`,
      'Error: database error 57014',
      `rotate-key: the revocation of key ${fresh.id} could not be recorded`,
    ]);
    expect(await store.pendingAdminAudits(fresh.tenantId)).toMatchObject([
      { event: 'api_key_revoked', reason: `key=${fresh.id}`, createdAt: clock.now() },
    ]);
  });

  it('says that the new key is still active when the end of the old key cannot be set and the revocation fails', async () => {
    const { store, audit, oldKeyId, rotate, keys, unchanged } = await rotation();
    store.failOn('setApiKeyExpiry');
    store.failOn('revokeApiKey');

    const { code, out, err } = await rotate();

    const { old, fresh } = await keys();
    expect({ code, out }).toEqual({ code: 1, out: [] });
    expect(old).toMatchObject(unchanged);
    expect(fresh.revokedAt).toBeNull();
    expect(err).toEqual([
      `rotate-key: the end of key ${oldKeyId} could not be set, and the new key could not be ` +
        `revoked: key ${fresh.id} is still active and is not shown, and key ${oldKeyId} is ` +
        `unchanged; run: revoke-key --key-id ${fresh.id}`,
      'Error: database error 57014',
      'Error: database error 57014',
    ]);
    expect(events(audit)).toEqual([['api_key_rotated', `old=${oldKeyId},new=${fresh.id}`]]);
  });

  it('revokes the new key and leaves the old key as it was when the end that stands cannot be read', async () => {
    const { store, clock, oldKeyId, rotate, keys, unchanged } = await rotation({
      oldKeyEndsInHours: 3,
    });
    // The first read finds the key to rotate. The second reads back the end it already had.
    store.failOn('findApiKeyById', 1);

    const { code, out, err } = await rotate();

    const { old, fresh } = await keys();
    expect({ code, out }).toEqual({ code: 1, out: [] });
    expect(old).toMatchObject(unchanged);
    expect(fresh.revokedAt).toEqual(clock.now());
    expect(err).toEqual([
      `rotate-key: the end of key ${oldKeyId} could not be read; the new key was revoked and ` +
        `is not shown, and key ${oldKeyId} is unchanged`,
      'Error: database error 57014',
    ]);
  });

  it('prints the new key without another read of the old one once the end is set', async () => {
    const { store, clock, oldKeyId, rotate, keys } = await rotation({ overlapHours: 2 });
    store.failOn('findApiKeyById', 1);
    const end = new Date(clock.now().getTime() + 2 * HOUR_MS);

    const { code, out, err } = await rotate();

    const { old, fresh } = await keys();
    expect({ code, err, lines: out.length }).toEqual({ code: 0, err: [], lines: 1 });
    expect(JSON.parse(out[0] ?? 'null')).toMatchObject({
      keyId: fresh.id,
      replacesKeyId: oldKeyId,
      oldKeyExpiresAt: end.toISOString(),
    });
    expect(old?.expiresAt).toEqual(end);
    expect(fresh.revokedAt).toBeNull();
  });
});
