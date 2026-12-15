import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { PostgresAuditStore } from '../audit/postgres.js';
import { type AuditStore, InMemoryAuditStore } from '../audit/store.js';
import { hashSecret } from '../auth/keys.js';
import { LocalKms } from '../crypto/kms.js';
import type { Database } from '../db/client.js';
import * as schema from '../db/schema.js';
import { InMemoryStore } from '../store/memory.js';
import { PostgresStore } from '../store/postgres.js';
import { insertTestRevealToken } from '../store/test-tokens.js';
import type { Store } from '../store/types.js';
import { FailingAuditStore, makeClock, type TestClock, testConfig } from '../test-helpers.js';
import { EnvelopeVaultProvider } from '../vault/envelope.js';
import { runAdmin, USAGE } from './commands.js';

const HOUR_MS = 3_600_000;
const vault = new EnvelopeVaultProvider(new LocalKms('test', 'test-secret'));

interface Issued {
  command: string;
  tenantId: string;
  keyId: string;
  mode: string;
  allowedRanges: string[] | null;
  key: string;
  replacesKeyId?: string;
  oldKeyExpiresAt?: string;
}

function harness(options: { store?: Store; audit?: AuditStore; clock?: TestClock } = {}) {
  const store = options.store ?? new InMemoryStore();
  const audit = options.audit ?? new InMemoryAuditStore();
  const clock = options.clock ?? makeClock();
  const out: string[] = [];
  const err: string[] = [];
  const run = async (...args: string[]) => {
    out.length = 0;
    err.length = 0;
    const code = await runAdmin(args, {
      store,
      vault,
      audit,
      now: clock.now,
      retention: { retentionDays: 90, auditRetentionDays: 400 },
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });
    return { code, out: [...out], err: [...err] };
  };
  /** Runs a command that must succeed with one line of JSON and returns that line, parsed. */
  const report = async <T>(...args: string[]): Promise<T> => {
    const result = await run(...args);
    expect({ code: result.code, lines: result.out.length }).toEqual({ code: 0, lines: 1 });
    return JSON.parse(result.out[0] ?? 'null') as T;
  };
  return { store, audit, clock, run, report };
}

const firstLine = (text: string) => text.split('\n')[0];

function recorded(audit: AuditStore) {
  if (!(audit instanceof InMemoryAuditStore)) throw new Error('not an in-memory audit store');
  return audit.events;
}

describe('key and tenant commands: arguments', () => {
  const tenant = randomUUID();
  const keyId = randomUUID();
  const unusable: string[][] = [
    ['list-card-reservations'],
    ['list-card-reservations', '--tenant', tenant, '--tenant', tenant],
    ['release-card-reservation', '--tenant', tenant, '--card-id', keyId],
    ['release-card-reservation', '--tenant', tenant, '--confirm-provider-clean'],
    [
      'release-card-reservation',
      '--tenant',
      tenant,
      '--card-id',
      'bad',
      '--confirm-provider-clean',
    ],
    ['issue-key'],
    ['issue-key', '--tenant'],
    ['issue-key', '--tenant', 'tenant-a'],
    ['issue-key', '--tenant', `${tenant}0`],
    ['issue-key', '--tenant', tenant, '--tenant', tenant],
    ['issue-key', '--tenant', tenant, '--mode', 'prod'],
    ['issue-key', '--tenant', tenant, '--mode', ''],
    ['issue-key', '--tenant', tenant, '--name', ''],
    ['issue-key', '--tenant', tenant, '--name', 'two\nlines'],
    ['issue-key', '--tenant', tenant, '--name', 'n'.repeat(201)],
    ['issue-key', '--tenant', tenant, '--name', '--mode'],
    ['issue-key', '--tenant', tenant, '--allow-cidr', '203.0.113.0/33'],
    ['issue-key', '--tenant', tenant, '--allow-cidr', 'example.com'],
    ['issue-key', '--tenant', tenant, '--allow-cidr', '203.0.113.0/24,198.51.100.0/24'],
    ['issue-key', '--tenant', tenant, '--allow-cidr', '203.0.113.0/24', '--allow-cidr', ''],
    ['issue-key', '--tenant', tenant, '--key-id', keyId],
    ['issue-key', '--tenant', tenant, 'extra'],
    ['rotate-key'],
    ['rotate-key', '--key-id', 'k-secret'],
    ['rotate-key', '--key-id', keyId, '--key-id', keyId],
    ['rotate-key', '--key-id', keyId, '--overlap-hours', 'soon'],
    ['rotate-key', '--key-id', keyId, '--overlap-hours', '1.5'],
    ['rotate-key', '--key-id', keyId, '--overlap-hours', ''],
    ['rotate-key', '--key-id', keyId, '--overlap-hours=-1'],
    ['rotate-key', '--key-id', keyId, '--overlap-hours', '1e2'],
    ['rotate-key', '--key-id', keyId, '--overlap-hours', '8761'],
    ['rotate-key', '--tenant', tenant],
    ['list-keys'],
    ['list-keys', '--tenant', 'tenant-a'],
    ['list-keys', '--tenant', tenant, '--mode', 'live'],
    ['revoke-key'],
    ['revoke-key', '--key-id', 'k-secret'],
    ['revoke-key', keyId],
    ['set-tenant-status', '--tenant', tenant],
    ['set-tenant-status', '--status', 'suspended'],
    ['set-tenant-status', '--tenant', tenant, '--status', 'deleted'],
    ['set-tenant-status', '--tenant', tenant, '--status', 'Active'],
    ['set-tenant-status', '--tenant', tenant, '--status', 'active', '--status', 'suspended'],
  ];

  // A title is one short line, whatever the arguments hold.
  const titled = unusable.map(
    (args) => [args.join(' ').replace(/\s+/g, ' ').slice(0, 90), args] as const,
  );

  it.each(titled)('prints the usage for "%s" and changes nothing', async (_line, args) => {
    const { store, audit, run } = harness();
    await store.insertApiKey({
      id: keyId,
      tenantId: tenant,
      kind: 'secret',
      keyHash: 'a-stored-hash',
      mode: 'live',
    });
    const before = await store.listApiKeys(tenant);

    expect(await run(...args)).toEqual({ code: 2, out: [], err: [USAGE] });
    expect(await store.listApiKeys(tenant)).toEqual(before);
    expect(await store.getTenantStatus(tenant)).toBe('active');
    expect(recorded(audit)).toEqual([]);
  });

  it('lists every command with its arguments in the usage', () => {
    expect(USAGE.split('\n')).toEqual([
      'usage: node dist/admin.js <command>',
      '  verify-keys',
      '  rewrap-keys',
      '  purge',
      '  issue-key --tenant <uuid> [--name <text>] [--mode live|test] [--allow-cidr <cidr>]...',
      '  rotate-key --key-id <uuid> [--overlap-hours <n>]',
      '  list-keys --tenant <uuid>',
      '  revoke-key --key-id <uuid>',
      '  set-tenant-status --tenant <uuid> --status active|suspended',
      '  list-card-reservations --tenant <uuid>',
      '  release-card-reservation --tenant <uuid> --card-id <uuid> --confirm-provider-clean',
    ]);
  });

  it('reads an id in capitals as the same id in small letters', async () => {
    const { store, report } = harness();
    const issued = await report<Issued>('issue-key', '--tenant', tenant.toUpperCase());
    expect(issued.tenantId).toBe(tenant);
    expect(await store.getTenantStatus(tenant)).toBe('active');
    const listed = await report<{ id: string }>('list-keys', '--tenant', tenant.toUpperCase());
    expect(listed.id).toBe(issued.keyId);
  });
});

describe('card reservation commands', () => {
  async function reserve(audit: AuditStore = new InMemoryAuditStore()) {
    const deps = harness({ audit, clock: makeClock(Date.now()) });
    const tenantId = randomUUID();
    const cardId = randomUUID();
    const slot = { tenantId, id: cardId, userId: 'alice' };
    await deps.store.ensureTenant(tenantId, 'one');
    await deps.store.reserveCard(slot, {
      perUser: 1,
      perTenant: 1,
      rowsPerUser: 1,
      rowsPerTenant: 1,
    });
    const args = [
      'release-card-reservation',
      '--tenant',
      tenantId,
      '--card-id',
      cardId,
      '--confirm-provider-clean',
    ];
    return { ...deps, slot, tenantId, cardId, args };
  }

  it('lists only the requested tenant and audits a confirmed release', async () => {
    const { store, audit, clock, run, report, slot, tenantId, cardId, args } = await reserve();
    const listed = await report('list-card-reservations', '--tenant', tenantId);
    const [held] = await store.listCardReservations(tenantId);
    expect(listed).toEqual({ tenantId, cardId, createdAt: held?.createdAt.toISOString() });
    expect((await run(...args)).code).toBe(1);
    expect(await store.hasCardReservation(slot)).toBe(true);
    clock.advanceMinutes(16);
    expect(await report(...args)).toEqual({ command: args[0], tenantId, cardId });
    expect(await store.hasCardReservation(slot)).toBe(false);
    expect(recorded(audit)).toMatchObject([
      { event: 'card_reservations_listed', tenantId, reason: 'count=1' },
      { event: 'card_reservation_released', tenantId, reason: `card=${cardId}` },
    ]);
  });

  it('retries the audit after a failed delivery without releasing twice', async () => {
    const { store, run, clock, slot, tenantId, args } = await reserve(new FailingAuditStore());
    clock.advanceMinutes(16);
    expect((await run(...args)).code).toBe(1);
    expect(await store.hasCardReservation(slot)).toBe(false);
    expect(await store.pendingAdminAudits(tenantId)).toHaveLength(1);
    const retry = harness({ store, clock });
    expect((await retry.run(...args)).code).toBe(1);
    expect(await store.pendingAdminAudits(tenantId)).toEqual([]);
    expect(recorded(retry.audit)).toMatchObject([{ event: 'card_reservation_released', tenantId }]);
  });
});

describe('issue-key', () => {
  it('issues a live secret key for a new tenant, stores only its hash and prints the key once', async () => {
    const { store, audit, clock, run } = harness();
    const tenant = randomUUID();

    const { code, out, err } = await run('issue-key', '--tenant', tenant);
    expect({ code, err, lines: out.length }).toEqual({ code: 0, err: [], lines: 1 });
    const issued = JSON.parse(out[0] ?? 'null') as Issued;
    expect(issued).toEqual({
      command: 'issue-key',
      tenantId: tenant,
      keyId: expect.stringMatching(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/) as string,
      mode: 'live',
      allowedRanges: null,
      key: expect.stringMatching(/^sk_live_[A-Za-z0-9_-]{43}$/) as string,
    });

    expect(await store.listApiKeys(tenant)).toEqual([
      {
        id: issued.keyId,
        tenantId: tenant,
        kind: 'secret',
        keyHash: hashSecret(issued.key),
        mode: 'live',
        createdAt: clock.now(),
        revokedAt: null,
        expiresAt: null,
        allowedCidrs: null,
        tenantStatus: 'active',
      },
    ]);
    expect(recorded(audit)).toEqual([
      {
        tenantId: tenant,
        userId: null,
        actor: 'admin-cli',
        mandateId: null,
        cardId: null,
        event: 'api_key_issued',
        outcome: 'success',
        reason: `key=${issued.keyId}`,
        at: clock.now(),
      },
    ]);
    const trail = JSON.stringify(recorded(audit));
    expect(trail).not.toContain(issued.key);
    expect(trail).not.toContain(hashSecret(issued.key));
    expect(out[0]).not.toContain(hashSecret(issued.key));
  });

  it('issues a different key each time', async () => {
    const { store, report } = harness();
    const tenant = randomUUID();
    const first = await report<Issued>('issue-key', '--tenant', tenant);
    const second = await report<Issued>('issue-key', '--tenant', tenant);
    expect(second.key).not.toBe(first.key);
    expect(second.keyId).not.toBe(first.keyId);
    expect(await store.listApiKeys(tenant)).toHaveLength(2);
  });

  it('issues a test key held to the address ranges it is given', async () => {
    const { store, report } = harness();
    const tenant = randomUUID();
    const ranges = ['203.0.113.0/24', '2001:db8::/32', '198.51.100.7'];
    const issued = await report<Issued>(
      'issue-key',
      ...['--tenant', tenant, '--mode', 'test'],
      ...ranges.flatMap((range) => ['--allow-cidr', range]),
    );
    expect(issued).toMatchObject({ mode: 'test', allowedRanges: ranges });
    expect(issued.key).toMatch(/^sk_test_[A-Za-z0-9_-]{43}$/);
    expect(await store.findApiKeyById(issued.keyId)).toMatchObject({
      mode: 'test',
      allowedCidrs: ranges,
    });
  });

  it('issues a key for a suspended tenant and says that it is refused for now', async () => {
    const { store, run } = harness();
    const tenant = randomUUID();
    await store.ensureTenant(tenant, 'a tenant');
    await store.setTenantStatus(tenant, 'suspended');

    const { code, out, err } = await run('issue-key', '--tenant', tenant);
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(err).toEqual([
      `issue-key: tenant ${tenant} is suspended; the key is refused until the tenant is active`,
    ]);
    expect(await store.getTenantStatus(tenant)).toBe('suspended');
  });

  it('revokes the new key and prints nothing of it when the audit record cannot be written', async () => {
    const { store, clock, run } = harness({ audit: new FailingAuditStore() });
    const tenant = randomUUID();

    const { code, out, err } = await run('issue-key', '--tenant', tenant);
    expect({ code, out }).toEqual({ code: 1, out: [] });
    expect(err.map(firstLine)).toEqual([
      'issue-key: the audit record could not be written; the new key was revoked and is not shown',
      'Error: audit store unavailable',
    ]);
    expect(await store.listApiKeys(tenant)).toEqual([
      expect.objectContaining({ kind: 'secret', revokedAt: clock.now() }),
    ]);
  });
});

describe('admin changes in PostgreSQL', () => {
  const db = drizzle(new PGlite(), { schema });
  const store = new PostgresStore(db as unknown as Database);
  const nameOf = async (tenant: string) =>
    (await db.select().from(schema.tenants).where(eq(schema.tenants.id, tenant)))[0]?.name;

  beforeAll(async () => {
    await migrate(db, { migrationsFolder: 'drizzle' });
  });

  it('recovers pending events after restart, including an interrupted acknowledgement', async () => {
    const tenant = randomUUID();
    const clock = makeClock();
    const issued = await harness({ store, clock }).report<Issued>('issue-key', '--tenant', tenant);
    const suspend = ['set-tenant-status', '--tenant', tenant, '--status', 'suspended'];
    const revoke = ['revoke-key', '--key-id', issued.keyId];
    const failed = harness({ store, clock, audit: new FailingAuditStore() });
    const suspendedAt = clock.now();
    expect((await failed.run(...suspend)).code).toBe(1);
    clock.advanceMinutes(1);
    const revokedAt = clock.now();
    expect((await failed.run(...revoke)).code).toBe(1);
    expect(await store.getTenantStatus(tenant)).toBe('suspended');
    expect((await store.findApiKeyById(issued.keyId))?.revokedAt).toEqual(revokedAt);
    expect(await store.pendingAdminAudits(tenant)).toHaveLength(2);

    // A new CLI process runs against the same database. Its first receipt gets lost.
    clock.advanceMinutes(5);
    const resumed = new PostgresStore(db as unknown as Database);
    const audit = new PostgresAuditStore(db as unknown as Database);
    const { run } = harness({ store: resumed, audit, clock });
    vi.spyOn(resumed, 'acknowledgeAdminAudit').mockRejectedValueOnce(new Error('interrupted'));
    expect((await run(...suspend)).code).toBe(1);
    expect(await resumed.pendingAdminAudits(tenant)).toHaveLength(2);
    expect((await run(...revoke)).code).toBe(0);
    expect((await run(...suspend)).code).toBe(0);
    expect(await resumed.pendingAdminAudits(tenant)).toEqual([]);
    const rows = await db
      .select()
      .from(schema.revealEvents)
      .where(eq(schema.revealEvents.tenantId, tenant))
      .orderBy(schema.revealEvents.createdAt);
    expect(rows).toMatchObject([
      {
        actor: 'admin-cli',
        event: 'tenant_status_changed',
        reason: 'status=suspended',
        createdAt: suspendedAt,
      },
      {
        actor: 'admin-cli',
        event: 'api_key_revoked',
        reason: `key=${issued.keyId}`,
        createdAt: revokedAt,
      },
    ]);
  });

  it('ends open reveal tokens even if the CLI stops immediately after the revocation commits', async () => {
    const tenantId = randomUUID();
    const { run, report, clock } = harness({ store });
    const issued = await report<Issued>('issue-key', '--tenant', tenantId);
    const tokenHash = randomUUID();
    await insertTestRevealToken(store, {
      tokenHash,
      keyId: issued.keyId,
      tenantId,
      userId: 'user',
      cardId: randomUUID(),
      mandateId: randomUUID(),
      createdAt: clock.now(),
      expiresAt: new Date(clock.now().getTime() + HOUR_MS),
      consumedAt: null,
    });
    const read = vi.spyOn(store, 'findApiKeyById').mockRejectedValueOnce(new Error('CLI stopped'));
    try {
      await expect(run('revoke-key', '--key-id', issued.keyId)).rejects.toThrow('CLI stopped');
    } finally {
      read.mockRestore();
    }
    expect((await store.findApiKeyById(issued.keyId))?.revokedAt).toEqual(clock.now());
    expect((await store.getRevealToken(tokenHash))?.expiresAt).toEqual(clock.now());
    expect(await store.pendingAdminAudits(tenantId)).toMatchObject([{ event: 'api_key_revoked' }]);
    expect((await run('revoke-key', '--key-id', issued.keyId)).code).toBe(0);
    expect(await store.pendingAdminAudits(tenantId)).toEqual([]);
  });

  it('records a single event for concurrent requests for the same change', async () => {
    const tenantId = randomUUID();
    await store.ensureTenant(tenantId, tenantId);
    const change = { event: 'tenant_status_changed', tenantId, status: 'suspended' } as const;
    const results = await Promise.all([
      store.applyAdminChange(change, new Date()),
      store.applyAdminChange(change, new Date()),
    ]);
    expect(results.filter((result) => result.changed)).toHaveLength(1);
    expect(await store.pendingAdminAudits(tenantId)).toHaveLength(1);
    const { run } = harness({ store });
    expect(
      (await run('set-tenant-status', '--tenant', tenantId, '--status', 'suspended')).code,
    ).toBe(0);
    expect(await store.pendingAdminAudits(tenantId)).toEqual([]);
  });

  it('names a new tenant with --name, and by its id without one', async () => {
    const { run } = harness({ store });
    const named = randomUUID();
    const unnamed = randomUUID();
    expect((await run('issue-key', '--tenant', named, '--name', 'Example Shop')).err).toEqual([]);
    expect((await run('issue-key', '--tenant', unnamed)).err).toEqual([]);
    expect(await nameOf(named)).toBe('Example Shop');
    expect(await nameOf(unnamed)).toBe(unnamed);
  });

  it('keeps the name of a tenant that has a row, and says so', async () => {
    const { run } = harness({ store });
    const tenant = randomUUID();
    await run('issue-key', '--tenant', tenant, '--name', 'First Name');

    const again = await run('issue-key', '--tenant', tenant, '--name', 'Second Name');
    expect(again.code).toBe(0);
    expect(again.err).toEqual([
      `issue-key: tenant ${tenant} already has a row; its name stays as it is`,
    ]);
    expect(await nameOf(tenant)).toBe('First Name');
    expect((await run('issue-key', '--tenant', tenant)).err).toEqual([]);
    expect(await store.listApiKeys(tenant)).toHaveLength(3);
  });
});

describe('rotate-key', () => {
  async function issuedKey(options: Parameters<typeof harness>[0] = {}) {
    const made = harness(options);
    const tenant = randomUUID();
    const ranges = ['203.0.113.0/24', '2001:db8::/32'];
    const old = await made.report<Issued>(
      'issue-key',
      ...['--tenant', tenant, '--mode', 'test'],
      ...ranges.flatMap((range) => ['--allow-cidr', range]),
    );
    recorded(made.audit).length = 0;
    made.clock.advanceMinutes(90);
    return { ...made, tenant, ranges, old };
  }

  it('issues a new key like the old one and ends the old one a day later', async () => {
    const { store, audit, clock, run, tenant, ranges, old } = await issuedKey();

    const { code, out, err } = await run('rotate-key', '--key-id', old.keyId);
    expect({ code, err, lines: out.length }).toEqual({ code: 0, err: [], lines: 1 });
    const rotated = JSON.parse(out[0] ?? 'null') as Issued;
    const expiry = new Date(clock.now().getTime() + 24 * HOUR_MS);
    expect(rotated).toEqual({
      command: 'rotate-key',
      tenantId: tenant,
      keyId: expect.any(String) as string,
      mode: 'test',
      allowedRanges: ranges,
      key: expect.stringMatching(/^sk_test_[A-Za-z0-9_-]{43}$/) as string,
      replacesKeyId: old.keyId,
      oldKeyExpiresAt: expiry.toISOString(),
    });
    expect(rotated.keyId).not.toBe(old.keyId);
    expect(rotated.key).not.toBe(old.key);

    expect(await store.findApiKeyById(old.keyId)).toMatchObject({
      keyHash: hashSecret(old.key),
      expiresAt: expiry,
      revokedAt: null,
    });
    expect(await store.findApiKeyById(rotated.keyId)).toEqual({
      id: rotated.keyId,
      tenantId: tenant,
      kind: 'secret',
      keyHash: hashSecret(rotated.key),
      mode: 'test',
      createdAt: clock.now(),
      revokedAt: null,
      expiresAt: null,
      allowedCidrs: ranges,
      tenantStatus: 'active',
    });
    expect(recorded(audit)).toEqual([
      {
        tenantId: tenant,
        userId: null,
        actor: 'admin-cli',
        mandateId: null,
        cardId: null,
        event: 'api_key_rotated',
        outcome: 'success',
        reason: `old=${old.keyId},new=${rotated.keyId}`,
        at: clock.now(),
      },
    ]);
    const trail = JSON.stringify(recorded(audit));
    expect(trail).not.toContain(rotated.key);
    expect(trail).not.toContain(hashSecret(rotated.key));
  });

  it('takes the overlap in whole hours, and none at all', async () => {
    const { store, clock, report, old } = await issuedKey();
    const longer = await report<Issued>(
      'rotate-key',
      '--key-id',
      old.keyId,
      '--overlap-hours',
      '72',
    );
    const in72Hours = new Date(clock.now().getTime() + 72 * HOUR_MS);
    expect(longer.oldKeyExpiresAt).toBe(in72Hours.toISOString());
    expect((await store.findApiKeyById(old.keyId))?.expiresAt).toEqual(in72Hours);

    const atOnce = await report<Issued>(
      'rotate-key',
      '--key-id',
      longer.keyId,
      '--overlap-hours',
      '0',
    );
    expect(atOnce.oldKeyExpiresAt).toBe(clock.now().toISOString());
    expect((await store.findApiKeyById(longer.keyId))?.expiresAt).toEqual(clock.now());
  });

  it('never moves the end of the old key later, and prints the end that stands', async () => {
    const { store, clock, report, old } = await issuedKey();
    await report<Issued>('rotate-key', '--key-id', old.keyId, '--overlap-hours', '1');
    const first = new Date(clock.now().getTime() + HOUR_MS);
    clock.advanceMinutes(30);

    const again = await report<Issued>(
      'rotate-key',
      '--key-id',
      old.keyId,
      '--overlap-hours',
      '24',
    );
    expect(again.oldKeyExpiresAt).toBe(first.toISOString());
    expect((await store.findApiKeyById(old.keyId))?.expiresAt).toEqual(first);
  });

  it('refuses a key that is revoked, has expired, is not a secret key or is not stored', async () => {
    const { store, audit, clock, run, tenant, old } = await issuedKey();
    const expired = randomUUID();
    const revoked = randomUUID();
    const publicKey = randomUUID();
    const oddMode = randomUUID();
    const base = { tenantId: tenant, kind: 'secret', mode: 'live' } as const;
    await store.insertApiKey({
      ...base,
      id: expired,
      keyHash: 'stored-hash-1',
      expiresAt: clock.now(),
    });
    await store.insertApiKey({ ...base, id: revoked, keyHash: 'stored-hash-2' });
    await store.revokeApiKey(revoked, clock.now());
    await store.insertApiKey({ ...base, id: publicKey, keyHash: 'stored-hash-3', kind: 'public' });
    await store.insertApiKey({ ...base, id: oddMode, keyHash: 'stored-hash-4', mode: 'staging' });
    const missing = randomUUID();
    const before = await store.listApiKeys(tenant);

    const refusals: Array<[string, string]> = [
      [missing, `rotate-key: no key with id ${missing}`],
      [revoked, `rotate-key: key ${revoked} is revoked`],
      [expired, `rotate-key: key ${expired} has expired`],
      [publicKey, `rotate-key: key ${publicKey} is not a secret key`],
      [oddMode, `rotate-key: key ${oddMode} has a mode other than live or test`],
    ];
    for (const [keyId, message] of refusals) {
      expect(await run('rotate-key', '--key-id', keyId)).toEqual({
        code: 1,
        out: [],
        err: [message],
      });
    }
    expect(await store.listApiKeys(tenant)).toEqual(before);
    expect(recorded(audit)).toEqual([]);
    expect((await store.findApiKeyById(old.keyId))?.expiresAt).toBeNull();
  });

  it('revokes the new key and leaves the old one as it was when the audit record cannot be written', async () => {
    const failing = new FailingAuditStore((event) => event === 'api_key_rotated');
    const { store, clock, run, tenant, old } = await issuedKey({ audit: failing });

    const { code, out, err } = await run('rotate-key', '--key-id', old.keyId);
    expect({ code, out }).toEqual({ code: 1, out: [] });
    expect(err.map(firstLine)).toEqual([
      'rotate-key: the audit record could not be written; the new key was revoked and is not ' +
        `shown, and key ${old.keyId} is unchanged`,
      'Error: audit store unavailable',
    ]);
    const keys = await store.listApiKeys(tenant);
    expect(keys).toEqual([
      expect.objectContaining({ id: old.keyId, revokedAt: null, expiresAt: null }),
      expect.objectContaining({ kind: 'secret', revokedAt: clock.now(), expiresAt: null }),
    ]);
  });
});

describe('rotate-key, from the first request to the end of the overlap', () => {
  it('keeps the old key working until the overlap ends and the new key from the start', async () => {
    const { store, clock, report } = harness();
    const tenant = randomUUID();
    const old = await report<Issued>('issue-key', '--tenant', tenant);
    const { app } = await buildApp({ config: testConfig(), store, clock: clock.now });
    const cards = (key: string) =>
      app.inject({
        method: 'GET',
        url: '/api/iframe/cards',
        headers: { 'x-api-key': key, 'x-user-id': 'user-1' },
      });
    const statuses = async (...keys: string[]) => {
      const responses = [];
      for (const key of keys) responses.push((await cards(key)).statusCode);
      return responses;
    };
    expect(await statuses(old.key)).toEqual([200]);

    const rotated = await report<Issued>(
      'rotate-key',
      '--key-id',
      old.keyId,
      '--overlap-hours',
      '2',
    );
    expect(await statuses(old.key, rotated.key)).toEqual([200, 200]);

    clock.advanceSeconds(2 * 3600 - 1);
    expect(await statuses(old.key, rotated.key)).toEqual([200, 200]);
    clock.advanceSeconds(1);
    expect(await statuses(old.key, rotated.key)).toEqual([401, 200]);
    clock.advanceMinutes(24 * 60);
    expect(await statuses(old.key, rotated.key)).toEqual([401, 200]);
    await app.close();
  });
});

describe('list-keys', () => {
  it('prints one line for each key of the tenant, the oldest first, and never a hash or a key', async () => {
    const { store, clock, run, report } = harness();
    const tenant = randomUUID();
    const first = await report<Issued>('issue-key', '--tenant', tenant, '--mode', 'test');
    const firstAt = clock.now();
    clock.advanceMinutes(1);
    const publicId = randomUUID();
    await store.insertApiKey({
      id: publicId,
      tenantId: tenant,
      kind: 'public',
      keyHash: hashSecret('pk_test_a-public-key-of-the-tenant'),
      mode: 'test',
      createdAt: clock.now(),
    });
    const publicAt = clock.now();
    clock.advanceMinutes(1);
    const second = await report<Issued>(
      'rotate-key',
      ...['--key-id', first.keyId, '--overlap-hours', '3'],
    );
    const secondAt = clock.now();
    clock.advanceMinutes(1);
    const third = await report<Issued>(
      'issue-key',
      ...['--tenant', tenant, '--allow-cidr', '203.0.113.0/24', '--allow-cidr', '2001:db8::1'],
    );
    const thirdAt = clock.now();
    await run('revoke-key', '--key-id', third.keyId);
    await report<Issued>('issue-key', '--tenant', randomUUID());

    const { code, out, err } = await run('list-keys', '--tenant', tenant);
    expect({ code, err }).toEqual({ code: 0, err: [] });
    expect(out.map((line) => JSON.parse(line) as unknown)).toEqual([
      {
        id: first.keyId,
        kind: 'secret',
        mode: 'test',
        created: firstAt.toISOString(),
        expires: new Date(secondAt.getTime() + 3 * HOUR_MS).toISOString(),
        revoked: null,
        allowedRanges: null,
      },
      {
        id: publicId,
        kind: 'public',
        mode: 'test',
        created: publicAt.toISOString(),
        expires: null,
        revoked: null,
        allowedRanges: null,
      },
      {
        id: second.keyId,
        kind: 'secret',
        mode: 'test',
        created: secondAt.toISOString(),
        expires: null,
        revoked: null,
        allowedRanges: null,
      },
      {
        id: third.keyId,
        kind: 'secret',
        mode: 'live',
        created: thirdAt.toISOString(),
        expires: null,
        revoked: thirdAt.toISOString(),
        allowedRanges: ['203.0.113.0/24', '2001:db8::1'],
      },
    ]);
    const printed = out.join('\n');
    for (const key of [first, second, third]) {
      expect(printed).not.toContain(key.key);
      expect(printed).not.toContain(hashSecret(key.key));
    }
    expect(printed).not.toContain(hashSecret('pk_test_a-public-key-of-the-tenant'));
  });

  it('prints no line for a tenant without keys, and says so', async () => {
    const { run } = harness();
    const tenant = randomUUID();
    expect(await run('list-keys', '--tenant', tenant)).toEqual({
      code: 0,
      out: [],
      err: [`list-keys: tenant ${tenant} has no keys`],
    });
  });

  it('writes no audit record', async () => {
    const { audit, run, report } = harness();
    const tenant = randomUUID();
    await report<Issued>('issue-key', '--tenant', tenant);
    recorded(audit).length = 0;
    await run('list-keys', '--tenant', tenant);
    expect(recorded(audit)).toEqual([]);
  });
});

describe('revoke-key', () => {
  it('revokes the key now and records it', async () => {
    const { store, audit, clock, run, report } = harness();
    const tenant = randomUUID();
    const issued = await report<Issued>('issue-key', '--tenant', tenant);
    recorded(audit).length = 0;
    clock.advanceMinutes(5);

    expect(await run('revoke-key', '--key-id', issued.keyId)).toEqual({
      code: 0,
      out: [
        JSON.stringify({
          command: 'revoke-key',
          tenantId: tenant,
          keyId: issued.keyId,
          revokedAt: clock.now().toISOString(),
          alreadyRevoked: false,
          revealTokensEnded: 0,
        }),
      ],
      err: [],
    });
    expect((await store.findApiKeyById(issued.keyId))?.revokedAt).toEqual(clock.now());
    expect(recorded(audit)).toEqual([
      {
        tenantId: tenant,
        userId: null,
        actor: 'admin-cli',
        mandateId: null,
        cardId: null,
        event: 'api_key_revoked',
        outcome: 'success',
        reason: `key=${issued.keyId}`,
        at: clock.now(),
      },
    ]);
  });

  it('says that a key was already revoked, ends successfully and keeps the first date', async () => {
    const { store, audit, clock, run, report } = harness();
    const tenant = randomUUID();
    const issued = await report<Issued>('issue-key', '--tenant', tenant);
    await run('revoke-key', '--key-id', issued.keyId);
    const first = clock.now();
    recorded(audit).length = 0;
    clock.advanceMinutes(5);

    expect(await run('revoke-key', '--key-id', issued.keyId)).toEqual({
      code: 0,
      out: [
        JSON.stringify({
          command: 'revoke-key',
          tenantId: tenant,
          keyId: issued.keyId,
          revokedAt: first.toISOString(),
          alreadyRevoked: true,
          revealTokensEnded: 0,
        }),
      ],
      err: [`revoke-key: key ${issued.keyId} was already revoked`],
    });
    expect((await store.findApiKeyById(issued.keyId))?.revokedAt).toEqual(first);
    expect(recorded(audit)).toEqual([]);
  });

  it('fails for a key that is not stored', async () => {
    const { audit, run } = harness();
    const missing = randomUUID();
    expect(await run('revoke-key', '--key-id', missing)).toEqual({
      code: 1,
      out: [],
      err: [`revoke-key: no key with id ${missing}`],
    });
    expect(recorded(audit)).toEqual([]);
  });

  it('leaves the key revoked and fails when the audit record cannot be written', async () => {
    const failing = new FailingAuditStore((event) => event === 'api_key_revoked');
    const { store, clock, run, report } = harness({ audit: failing });
    const issued = await report<Issued>('issue-key', '--tenant', randomUUID());

    expect(await run('revoke-key', '--key-id', issued.keyId)).toEqual({
      code: 1,
      out: [],
      err: [
        `revoke-key: key ${issued.keyId} is revoked, but the audit record could not be written`,
      ],
    });
    expect((await store.findApiKeyById(issued.keyId))?.revokedAt).toEqual(clock.now());
    const revokedAt = clock.now();
    clock.advanceMinutes(1);
    const retry = harness({ store, clock });
    expect((await retry.run('revoke-key', '--key-id', issued.keyId)).code).toBe(0);
    expect((await retry.run('revoke-key', '--key-id', issued.keyId)).code).toBe(0);
    expect(recorded(retry.audit)).toMatchObject([{ event: 'api_key_revoked', at: revokedAt }]);
  });
});

describe('set-tenant-status', () => {
  async function tenantWithKey(options: Parameters<typeof harness>[0] = {}) {
    const made = harness(options);
    const tenant = randomUUID();
    await made.report<Issued>('issue-key', '--tenant', tenant);
    recorded(made.audit).length = 0;
    made.clock.advanceMinutes(5);
    return { ...made, tenant };
  }

  it('suspends a tenant, sets it active again, and records each change', async () => {
    const { store, audit, clock, run, tenant } = await tenantWithKey();
    const record = {
      tenantId: tenant,
      userId: null,
      actor: 'admin-cli',
      mandateId: null,
      cardId: null,
      event: 'tenant_status_changed',
      outcome: 'success',
      at: clock.now(),
    };

    expect(await run('set-tenant-status', '--tenant', tenant, '--status', 'suspended')).toEqual({
      code: 0,
      out: [
        JSON.stringify({
          command: 'set-tenant-status',
          tenantId: tenant,
          status: 'suspended',
          changed: true,
        }),
      ],
      err: [],
    });
    expect(await store.getTenantStatus(tenant)).toBe('suspended');
    expect(recorded(audit)).toEqual([{ ...record, reason: 'status=suspended' }]);

    const active = await run('set-tenant-status', '--tenant', tenant, '--status', 'active');
    expect(active.code).toBe(0);
    expect(await store.getTenantStatus(tenant)).toBe('active');
    expect(recorded(audit)).toEqual([
      { ...record, reason: 'status=suspended' },
      { ...record, reason: 'status=active' },
    ]);
  });

  it('changes and records nothing when the tenant already has the status', async () => {
    const { store, audit, run, tenant } = await tenantWithKey();
    expect(await run('set-tenant-status', '--tenant', tenant, '--status', 'active')).toEqual({
      code: 0,
      out: [
        JSON.stringify({
          command: 'set-tenant-status',
          tenantId: tenant,
          status: 'active',
          changed: false,
        }),
      ],
      err: [],
    });
    expect(await store.getTenantStatus(tenant)).toBe('active');
    expect(recorded(audit)).toEqual([]);
  });

  it('fails for a tenant that has no row and gives it none', async () => {
    const { store, audit, run } = harness();
    const missing = randomUUID();
    for (const status of ['active', 'suspended']) {
      expect(await run('set-tenant-status', '--tenant', missing, '--status', status)).toEqual({
        code: 1,
        out: [],
        err: [`set-tenant-status: no tenant with id ${missing}`],
      });
    }
    expect(await store.getTenantStatus(missing)).toBeNull();
    expect(recorded(audit)).toEqual([]);
  });

  it('leaves the tenant suspended and fails when the audit record cannot be written', async () => {
    const failing = new FailingAuditStore((event) => event === 'tenant_status_changed');
    const { store, run, tenant } = await tenantWithKey({ audit: failing });
    expect(await run('set-tenant-status', '--tenant', tenant, '--status', 'suspended')).toEqual({
      code: 1,
      out: [],
      err: [
        `set-tenant-status: tenant ${tenant} is suspended, but the audit record could not be written`,
      ],
    });
    expect(await store.getTenantStatus(tenant)).toBe('suspended');
    const retry = harness({ store });
    expect(
      (await retry.run('set-tenant-status', '--tenant', tenant, '--status', 'suspended')).code,
    ).toBe(0);
    expect(recorded(retry.audit)).toMatchObject([
      { event: 'tenant_status_changed', reason: 'status=suspended' },
    ]);
  });
});
