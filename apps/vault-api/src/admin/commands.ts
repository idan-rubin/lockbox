import type { AuditStore } from '../audit/store.js';
import { databaseErrorCode, isConnectionError, isQueryError } from '../errors.js';
import { purgeExpired, type RetentionPeriods } from '../retention.js';
import type { CardVaultRef, Store } from '../store/types.js';
import { cardSecrets, type CardSecret } from '../vault/aad.js';
import { keyFailureReason } from '../vault/key-check.js';
import {
  isRewrappable,
  type RewrappableVault,
  type VaultProvider,
  type WrappingKey,
} from '../vault/provider.js';
import {
  isKeyCommand,
  KEY_COMMAND_USAGE,
  type KeyCommand,
  parseKeyCommand,
  runKeyCommand,
} from './keys.js';
import {
  isReservationCommand,
  parseReservationCommand,
  RESERVATION_USAGE,
  type ReservationCommand,
  runReservationCommand,
} from './reservations.js';

export interface AdminDeps {
  store: Store;
  vault: VaultProvider;
  /** What `purge` needs: where its audit row goes, the time, and how long rows are kept. */
  audit: AuditStore;
  now: () => Date;
  retention: RetentionPeriods;
  /** The report: one line of JSON, which scripts/deploy.sh reads. */
  out: (line: string) => void;
  /** Diagnostics: one line for each card a report counts as a problem. */
  err: (line: string) => void;
}

interface KeyDeps extends AdminDeps {
  vault: VaultProvider & RewrappableVault;
}

type MaintenanceCommand = 'verify-keys' | 'rewrap-keys' | 'purge';
export type AdminCommand = MaintenanceCommand | KeyCommand | ReservationCommand;

const PAGE_SIZE = 200;
// Each failure can take a key-service deadline, so a service that is down must end the run.
const MAX_FAILURES_IN_A_ROW = 10;
export const USAGE = [
  'usage: node dist/admin.js <command>',
  ...['verify-keys', 'rewrap-keys', 'purge', ...KEY_COMMAND_USAGE, ...RESERVATION_USAGE].map(
    (line) => `  ${line}`,
  ),
].join('\n');

function isMaintenanceCommand(command: string | undefined): command is MaintenanceCommand {
  return command === 'verify-keys' || command === 'rewrap-keys' || command === 'purge';
}

export function isAdminCommand(command: string | undefined): command is AdminCommand {
  return isMaintenanceCommand(command) || isKeyCommand(command) || isReservationCommand(command);
}

type AdminAction = (deps: AdminDeps) => Promise<number>;

function parseAdminInvocation(args: readonly string[]): AdminAction | null {
  const [command, ...rest] = args;
  if (isReservationCommand(command)) {
    const input = parseReservationCommand(command, rest);
    return input && ((deps) => runReservationCommand(input, deps));
  }
  if (isKeyCommand(command)) {
    const input = parseKeyCommand(args);
    return input && ((deps) => runKeyCommand(input, deps));
  }
  if (rest.length || !isMaintenanceCommand(command)) return null;
  if (command === 'purge') return purge;
  return (deps) => runKeyMaintenance(command, deps);
}

/**
 * True when the command exists and takes the arguments that follow it. The entry point asks
 * this before it loads anything, so a mistyped command line never reaches the database.
 */
export function isAdminInvocation(args: readonly string[]): boolean {
  return parseAdminInvocation(args) !== null;
}

async function* storedCards(store: Store): AsyncGenerator<CardVaultRef> {
  let afterId: string | null = null;
  for (;;) {
    const page: CardVaultRef[] = await store.listCardVaultRefs(afterId, PAGE_SIZE);
    yield* page;
    const last = page.at(-1);
    if (!last || page.length < PAGE_SIZE) return;
    afterId = last.id;
  }
}

function secretInput({ tenantId, vaultRef, aad }: CardSecret, ref = vaultRef) {
  return { tenantId, vaultRef: ref, aad };
}

/** Names a card and the key its reference names. It never carries the reference itself. */
function cardLine(
  command: AdminCommand,
  counted: string,
  card: CardSecret,
  key: WrappingKey,
  reason: string,
): string {
  const keyId = key.id === null ? 'unparsed' : JSON.stringify(key.id);
  const field = card.field === 'metadataRef' ? ' metadata' : '';
  return `${command}: ${counted} card ${card.id} tenant ${card.tenantId}${field} key ${keyId}: ${reason}`;
}

function unknownKeyReason(key: WrappingKey): string {
  return key.id === null ? 'the reference does not parse' : 'this vault does not hold that key';
}

function failureReason(err: unknown): string {
  // A JSON syntax error quotes the text it failed on, which here is stored or key data.
  if (err instanceof SyntaxError) return 'invalid JSON';
  // A failed swap can include both references in the database error's query parameters.
  const kind = isQueryError(err) ? 'database' : isConnectionError(err) ? 'connection' : null;
  if (kind) {
    const code = databaseErrorCode(err);
    return code ? `${kind} error ${code}` : `${kind} error`;
  }
  return keyFailureReason(err);
}

function stopLine(command: AdminCommand, action: string): string {
  return (
    `${command}: stopped after ${MAX_FAILURES_IN_A_ROW} cards in a row failed to ${action}. ` +
    'The key service may be unreachable or the key wrong.'
  );
}

function reportLine(report: object, stopped: boolean): string {
  return JSON.stringify(stopped ? { ...report, stopped } : report);
}

/** Count each card once, even partway through rewrapping its two references. */
async function verifyKeys({ store, vault, out, err }: KeyDeps): Promise<number> {
  const report = {
    command: 'verify-keys',
    total: 0,
    current: 0,
    previous: 0,
    unknown: 0,
    unreadable: 0,
  };
  const unknownKeyIds = new Set<string>();
  let failuresInARow = 0;
  for await (const card of storedCards(store)) {
    report.total += 1;
    let state: WrappingKey['state'] = 'current';
    let unreadable = false;
    for (const secret of cardSecrets(card)) {
      const key = vault.wrappingKey(secret.vaultRef);
      if (key.state === 'unknown') {
        state = 'unknown';
        if (key.id !== null) unknownKeyIds.add(key.id);
        err(cardLine('verify-keys', 'unknown', secret, key, unknownKeyReason(key)));
        continue;
      }
      if (state === 'current') state = key.state;
      try {
        await vault.verify(secretInput(secret));
      } catch (cause) {
        unreadable = true;
        err(cardLine('verify-keys', 'unreadable', secret, key, failureReason(cause)));
      }
    }
    report[state] += 1;
    if (unreadable) {
      report.unreadable += 1;
      failuresInARow += 1;
      if (failuresInARow === MAX_FAILURES_IN_A_ROW) break;
    } else if (state !== 'unknown') {
      failuresInARow = 0;
    }
  }
  const stopped = failuresInARow === MAX_FAILURES_IN_A_ROW;
  if (stopped) err(stopLine('verify-keys', 'decrypt'));
  out(reportLine({ ...report, unknownKeyIds: [...unknownKeyIds].sort() }, stopped));
  return report.unknown + report.unreadable > 0 ? 1 : 0;
}

/** Moves references wrapped by a previous key to the current one. Safe to run again. */
async function rewrapKeys({ store, vault, out, err }: KeyDeps): Promise<number> {
  const report = { command: 'rewrap-keys', total: 0, rewrapped: 0, current: 0, failed: 0 };
  let failuresInARow = 0;
  for await (const card of storedCards(store)) {
    report.total += 1;
    let outcome: 'current' | 'failed' | 'rewrapped' = 'current';
    for (const secret of cardSecrets(card)) {
      const key = vault.wrappingKey(secret.vaultRef);
      if (key.state === 'current') continue;
      const failed = (reason: string) =>
        err(cardLine('rewrap-keys', 'failed', secret, key, reason));
      if (key.state === 'unknown') {
        failed(unknownKeyReason(key));
        outcome = 'failed';
        break;
      }
      try {
        const { vaultRef } = await vault.rewrap(secret.vaultRef);
        await vault.verify(secretInput(secret, vaultRef));
        failuresInARow = 0;
        const replaced = await store.replaceCardVaultRef(
          card.tenantId,
          card.id,
          secret.vaultRef,
          vaultRef,
          secret.field,
        );
        if (!replaced) {
          failed('the stored reference changed during the run');
          outcome = 'failed';
          break;
        }
        outcome = 'rewrapped';
      } catch (cause) {
        failed(failureReason(cause));
        failuresInARow += 1;
        outcome = 'failed';
        break;
      }
    }
    report[outcome] += 1;
    if (failuresInARow === MAX_FAILURES_IN_A_ROW) break;
  }
  const stopped = failuresInARow === MAX_FAILURES_IN_A_ROW;
  if (stopped) err(stopLine('rewrap-keys', 'rewrap'));
  out(reportLine(report, stopped));
  return report.failed > 0 ? 1 : 0;
}

/** Runs the retention purge once, the same one the server runs every day. */
async function purge({ store, audit, vault, now, retention, out }: AdminDeps): Promise<number> {
  const counts = await purgeExpired({ store, audit, vault }, now(), retention);
  out(JSON.stringify({ command: 'purge', ...counts }));
  return 0;
}

/** Runs one operator command and returns its exit code. */
export function runAdmin(args: readonly string[], deps: AdminDeps): Promise<number> {
  const command = parseAdminInvocation(args);
  if (command === null) {
    deps.err(USAGE);
    return Promise.resolve(2);
  }
  return command(deps);
}

function runKeyMaintenance(
  command: 'verify-keys' | 'rewrap-keys',
  deps: AdminDeps,
): Promise<number> {
  const { vault } = deps;
  if (!isRewrappable(vault)) {
    deps.err(`${command} needs LOCKBOX_VAULT_PROVIDER=envelope`);
    return Promise.resolve(2);
  }
  const keyDeps = { ...deps, vault };
  return command === 'verify-keys' ? verifyKeys(keyDeps) : rewrapKeys(keyDeps);
}
