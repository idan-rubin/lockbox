import { randomBytes, randomUUID } from 'node:crypto';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { freeText } from '@lockbox/types';
import { z } from 'zod';
import { flushAdminAudits, recordAdminEvent } from '../audit/admin.js';
import type { AuditEvent, AuditStore } from '../audit/store.js';
import { isAddressRange } from '../auth/address-ranges.js';
import { hashSecret } from '../auth/keys.js';
import { describeError } from '../logging.js';
import type { ApiKeyRecord, Store, TenantStatus } from '../store/types.js';

export type KeyCommand =
  'issue-key' | 'rotate-key' | 'list-keys' | 'revoke-key' | 'set-tenant-status';

/** One usage line for each command, as an operator types it after `node dist/admin.js`. */
export const KEY_COMMAND_USAGE: readonly string[] = [
  'issue-key --tenant <uuid> [--name <text>] [--mode live|test] [--allow-cidr <cidr>]...',
  'rotate-key --key-id <uuid> [--overlap-hours <n>]',
  'list-keys --tenant <uuid>',
  'revoke-key --key-id <uuid>',
  'set-tenant-status --tenant <uuid> --status active|suspended',
];

/** What the key and tenant commands need: the store, the audit trail, the time and the output. */
export interface KeyCommandDeps {
  store: Store;
  audit: AuditStore;
  now: () => Date;
  /** The result: one line of JSON. For issue-key and rotate-key it carries the new key, once. */
  out: (line: string) => void;
  /** What went wrong, or what the operator should know. Never a key or a hash. */
  err: (line: string) => void;
}

type KeyMode = 'live' | 'test';

export type KeyCommandInput =
  | {
      command: 'issue-key';
      tenantId: string;
      name: string | null;
      mode: KeyMode;
      allowedCidrs: string[] | null;
    }
  | { command: 'rotate-key'; keyId: string; overlapHours: number }
  | { command: 'list-keys'; tenantId: string }
  | { command: 'revoke-key'; keyId: string }
  | { command: 'set-tenant-status'; tenantId: string; status: TenantStatus };

const HOUR_MS = 3_600_000;
const DEFAULT_OVERLAP_HOURS = 24;
// A year. Longer than that is a second key, not an overlap.
const MAX_OVERLAP_HOURS = 8760;
const MAX_NAME_LENGTH = 200;

// Any UUID the database stores, whatever its version. The database reads capitals as small
// letters, so the commands do the same.
const uuid = z.guid().transform((id) => id.toLowerCase());
const keyModes = z.enum(['live', 'test']);
const tenantStatuses = z.enum(['active', 'suspended']);
const tenantName = freeText(MAX_NAME_LENGTH).min(1);
const overlapHours = z
  .string()
  .regex(/^(0|[1-9]\d{0,3})$/)
  .transform(Number)
  .refine((hours) => hours <= MAX_OVERLAP_HOURS);
const addressRange = z.string().refine(isAddressRange);

const inputs = {
  'issue-key': z.strictObject({
    tenant: uuid,
    name: tenantName.optional(),
    mode: keyModes.optional(),
    'allow-cidr': z.array(addressRange).optional(),
  }),
  'rotate-key': z.strictObject({ 'key-id': uuid, 'overlap-hours': overlapHours.optional() }),
  'list-keys': z.strictObject({ tenant: uuid }),
  'revoke-key': z.strictObject({ 'key-id': uuid }),
  'set-tenant-status': z.strictObject({ tenant: uuid, status: tenantStatuses }),
};

const text = { type: 'string' } as const;
const options = {
  'issue-key': {
    tenant: text,
    name: text,
    mode: text,
    'allow-cidr': { type: 'string', multiple: true },
  },
  'rotate-key': { 'key-id': text, 'overlap-hours': text },
  'list-keys': { tenant: text },
  'revoke-key': { 'key-id': text },
  'set-tenant-status': { tenant: text, status: text },
} satisfies Record<KeyCommand, NonNullable<ParseArgsConfig['options']>>;

export function isKeyCommand(command: string | undefined): command is KeyCommand {
  return command !== undefined && Object.hasOwn(options, command);
}

/** The options after the command, or null when the command does not take them as they are. */
function optionValues(
  command: KeyCommand,
  args: readonly string[],
): Record<string, unknown> | null {
  const commandOptions: NonNullable<ParseArgsConfig['options']> = options[command];
  try {
    const { values, tokens } = parseArgs({
      args: [...args],
      options: commandOptions,
      strict: true,
      allowPositionals: false,
      tokens: true,
    });
    // An option given twice would silently keep its last value.
    const seen = new Set<string>();
    for (const token of tokens) {
      if (token.kind !== 'option') continue;
      if (seen.has(token.name) && commandOptions[token.name]?.multiple !== true) return null;
      seen.add(token.name);
    }
    return values;
  } catch {
    return null;
  }
}

/**
 * Reads a key or tenant command and its arguments. Null when an argument is missing, unknown,
 * repeated or not a value the command takes: the caller prints the usage.
 */
export function parseKeyCommand(args: readonly string[]): KeyCommandInput | null {
  const [command, ...rest] = args;
  if (!isKeyCommand(command)) return null;
  const values = optionValues(command, rest);
  if (values === null) return null;
  switch (command) {
    case 'issue-key': {
      const parsed = inputs[command].safeParse(values);
      if (!parsed.success) return null;
      return {
        command,
        tenantId: parsed.data.tenant,
        name: parsed.data.name ?? null,
        mode: parsed.data.mode ?? 'live',
        allowedCidrs: parsed.data['allow-cidr'] ?? null,
      };
    }
    case 'rotate-key': {
      const parsed = inputs[command].safeParse(values);
      if (!parsed.success) return null;
      return {
        command,
        keyId: parsed.data['key-id'],
        overlapHours: parsed.data['overlap-hours'] ?? DEFAULT_OVERLAP_HOURS,
      };
    }
    case 'list-keys': {
      const parsed = inputs[command].safeParse(values);
      return parsed.success ? { command, tenantId: parsed.data.tenant } : null;
    }
    case 'revoke-key': {
      const parsed = inputs[command].safeParse(values);
      return parsed.success ? { command, keyId: parsed.data['key-id'] } : null;
    }
    case 'set-tenant-status': {
      const parsed = inputs[command].safeParse(values);
      if (!parsed.success) return null;
      return { command, tenantId: parsed.data.tenant, status: parsed.data.status };
    }
  }
}

/** Writes the audit row of a change. */
async function record(
  { audit, now }: KeyCommandDeps,
  event: AuditEvent,
  tenantId: string,
  reason: string,
): Promise<void> {
  await recordAdminEvent(audit, event, tenantId, reason, now());
}

interface NewSecretKey {
  id: string;
  /** The key itself. It exists here and in the one line the command prints, nowhere else. */
  key: string;
}

/** Makes a secret key inside the vault and stores its hash. */
async function storeNewSecretKey(
  { store, now }: KeyCommandDeps,
  like: { tenantId: string; mode: KeyMode; allowedCidrs: string[] | null },
): Promise<NewSecretKey> {
  // A rotation inherits the mode, but no bytes of the old credential.
  const prefix = like.mode === 'live' ? 'sk_live_' : 'sk_test_';
  const key = prefix + randomBytes(32).toString('base64url');
  const id = randomUUID();
  await store.insertApiKey({
    id,
    tenantId: like.tenantId,
    kind: 'secret',
    keyHash: hashSecret(key),
    mode: like.mode,
    allowedCidrs: like.allowedCidrs,
    createdAt: now(),
  });
  return { id, key };
}

/**
 * Takes back a new key that is stored but cannot be handed out, and says what failed and
 * why. The key is never shown. True when it is revoked; when it cannot be revoked either,
 * the operator is told that it is still active and how to revoke it.
 */
async function withdrawNewKey(
  { store, err }: KeyCommandDeps,
  command: KeyCommand,
  id: string,
  at: Date,
  failed: { what: string; cause: unknown; rest?: string; rotationRecorded?: boolean },
): Promise<boolean> {
  const { what, cause, rest = '' } = failed;
  try {
    if (failed.rotationRecorded) {
      // A recorded rotation needs a matching revocation. The new key was never handed
      // out, so withdrawing it must leave the tenant's other reveal tokens alone.
      await store.applyAdminChange(
        { event: 'api_key_revoked', keyId: id, expireTokens: false },
        at,
      );
    } else {
      await store.revokeApiKey(id, at);
    }
  } catch (revokeFailure) {
    err(
      `${command}: ${what}, and the new key could not be revoked: ` +
        `key ${id} is still active and is not shown${rest}; run: revoke-key --key-id ${id}`,
    );
    err(describeError(cause));
    err(describeError(revokeFailure));
    return false;
  }
  err(`${command}: ${what}; the new key was revoked and is not shown${rest}`);
  err(describeError(cause));
  return true;
}

async function issueKey(
  input: Extract<KeyCommandInput, { command: 'issue-key' }>,
  deps: KeyCommandDeps,
): Promise<number> {
  const { store, now, out, err } = deps;
  const { command, tenantId, mode: keyMode, allowedCidrs } = input;
  const statusBefore = await store.getTenantStatus(tenantId);
  await store.ensureTenant(tenantId, input.name ?? tenantId);
  if (statusBefore !== null && input.name !== null) {
    err(`${command}: tenant ${tenantId} already has a row; its name stays as it is`);
  }

  const { id, key } = await storeNewSecretKey(deps, { tenantId, mode: keyMode, allowedCidrs });
  try {
    await record(deps, 'api_key_issued', tenantId, `key=${id}`);
  } catch (cause) {
    const what = 'the audit record could not be written';
    await withdrawNewKey(deps, command, id, now(), { what, cause });
    return 1;
  }
  if (statusBefore === 'suspended') {
    err(
      `${command}: tenant ${tenantId} is suspended; ` +
        'the key is refused until the tenant is active',
    );
  }
  out(
    JSON.stringify({
      command,
      tenantId,
      keyId: id,
      mode: keyMode,
      allowedRanges: allowedCidrs,
      key,
    }),
  );
  return 0;
}

/** Why a key cannot be rotated, or null when it can. */
function rotationRefusal(key: ApiKeyRecord, now: Date): string | null {
  if (key.kind !== 'secret') return 'is not a secret key';
  if (key.revokedAt !== null) return 'is revoked';
  if (key.expiresAt !== null && key.expiresAt <= now) return 'has expired';
  if (!keyModes.safeParse(key.mode).success) return 'has a mode other than live or test';
  return null;
}

async function rotateKey(
  input: Extract<KeyCommandInput, { command: 'rotate-key' }>,
  deps: KeyCommandDeps,
): Promise<number> {
  const { store, now, out, err } = deps;
  const { command, keyId } = input;
  const at = now();
  const old = await store.findApiKeyById(keyId);
  if (old === null) {
    err(`${command}: no key with id ${keyId}`);
    return 1;
  }
  const refusal = rotationRefusal(old, at);
  if (refusal !== null) {
    err(`${command}: key ${keyId} ${refusal}`);
    return 1;
  }

  const { tenantId, allowedCidrs } = old;
  const keyMode = keyModes.parse(old.mode);
  const { id, key } = await storeNewSecretKey(deps, { tenantId, mode: keyMode, allowedCidrs });
  const rest = `, and key ${keyId} is unchanged`;
  // The record comes before the old key gets its end: an end, once set, cannot be taken back.
  try {
    await record(deps, 'api_key_rotated', tenantId, `old=${keyId},new=${id}`);
  } catch (cause) {
    const what = 'the audit record could not be written';
    await withdrawNewKey(deps, command, id, at, { what, cause, rest });
    return 1;
  }
  let oldKeyEnd: Date | null = new Date(at.getTime() + input.overlapHours * HOUR_MS);
  let step = 'set';
  try {
    if (!(await store.setApiKeyExpiry(keyId, oldKeyEnd))) {
      // An end the old key already had is never moved later: that one is read back. The old
      // key is unchanged then, so the new key can still be taken back if the read fails.
      step = 'read';
      oldKeyEnd = (await store.findApiKeyById(keyId))?.expiresAt ?? null;
    }
  } catch (cause) {
    const what = `the end of key ${keyId} could not be ${step}`;
    const revoked = await withdrawNewKey(deps, command, id, at, {
      what,
      cause,
      rest,
      rotationRecorded: true,
    });
    // The rotation is on record, so the end of its new key is recorded too.
    if (revoked && !(await flushAdminAudits(deps, tenantId))) {
      err(`${command}: the revocation of key ${id} could not be recorded`);
    }
    return 1;
  }
  out(
    JSON.stringify({
      command,
      tenantId,
      keyId: id,
      mode: keyMode,
      allowedRanges: allowedCidrs,
      key,
      replacesKeyId: keyId,
      oldKeyExpiresAt: oldKeyEnd?.toISOString() ?? null,
    }),
  );
  return 0;
}

async function listKeys(
  input: Extract<KeyCommandInput, { command: 'list-keys' }>,
  { store, out, err }: KeyCommandDeps,
): Promise<number> {
  const keys = await store.listApiKeys(input.tenantId);
  if (keys.length === 0) err(`${input.command}: tenant ${input.tenantId} has no keys`);
  for (const key of keys) {
    out(
      JSON.stringify({
        id: key.id,
        kind: key.kind,
        mode: key.mode,
        created: key.createdAt.toISOString(),
        expires: key.expiresAt?.toISOString() ?? null,
        revoked: key.revokedAt?.toISOString() ?? null,
        allowedRanges: key.allowedCidrs,
      }),
    );
  }
  return 0;
}

async function revokeKey(
  input: Extract<KeyCommandInput, { command: 'revoke-key' }>,
  deps: KeyCommandDeps,
): Promise<number> {
  const { store, now, out, err } = deps;
  const { command, keyId } = input;
  const at = now();
  const result = await store.applyAdminChange(
    { event: 'api_key_revoked', keyId, expireTokens: true },
    at,
  );
  const { changed } = result;
  const key = await store.findApiKeyById(keyId);
  if (key === null || key.revokedAt === null) {
    err(`${command}: no key with id ${keyId}`);
    return 1;
  }
  const { tenantId } = key;
  // A reveal token does not name the key that asked for it, so every open one of the tenant
  // ends, on a rerun as well.
  const revealTokensEnded = changed
    ? result.revealTokensEnded
    : await store.expireRevealTokens(tenantId, at);
  if (!(await flushAdminAudits(deps, tenantId))) {
    err(`${command}: key ${keyId} is revoked, but the audit record could not be written`);
    return 1;
  }
  if (!changed) err(`${command}: key ${keyId} was already revoked`);
  out(
    JSON.stringify({
      command,
      tenantId,
      keyId,
      revokedAt: key.revokedAt.toISOString(),
      alreadyRevoked: !changed,
      revealTokensEnded,
    }),
  );
  return 0;
}

async function setTenantStatus(
  input: Extract<KeyCommandInput, { command: 'set-tenant-status' }>,
  deps: KeyCommandDeps,
): Promise<number> {
  const { store, out, err } = deps;
  const { command, tenantId, status: wanted } = input;
  const { changed } = await store.applyAdminChange(
    { event: 'tenant_status_changed', tenantId, status: wanted },
    deps.now(),
  );
  // A tenant without a row has no status to change, and the store gives it none.
  if (!changed && (await store.getTenantStatus(tenantId)) === null) {
    err(`${command}: no tenant with id ${tenantId}`);
    return 1;
  }
  if (!(await flushAdminAudits(deps, tenantId))) {
    err(`${command}: tenant ${tenantId} is ${wanted}, but the audit record could not be written`);
    return 1;
  }
  out(JSON.stringify({ command, tenantId, status: wanted, changed }));
  return 0;
}

/** Runs one key or tenant command and returns its exit code. */
export function runKeyCommand(input: KeyCommandInput, deps: KeyCommandDeps): Promise<number> {
  switch (input.command) {
    case 'issue-key':
      return issueKey(input, deps);
    case 'rotate-key':
      return rotateKey(input, deps);
    case 'list-keys':
      return listKeys(input, deps);
    case 'revoke-key':
      return revokeKey(input, deps);
    case 'set-tenant-status':
      return setTenantStatus(input, deps);
  }
}
