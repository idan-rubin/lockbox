import type { AuditStore } from '../audit/store.js';
import { databaseErrorCode, isConnectionError, isQueryError } from '../errors.js';
import { purgeExpired, type RetentionPeriods } from '../retention.js';
import type { CardVaultRef, Store } from '../store/types.js';
import { panAad } from '../vault/aad.js';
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

function panInput(card: CardVaultRef, vaultRef = card.vaultRef) {
  return { tenantId: card.tenantId, vaultRef, aad: panAad(card.tenantId, card.id) };
}

/** Names a card and the key its reference names. It never carries the reference itself. */
function cardLine(
  command: AdminCommand,
  counted: string,
  card: CardVaultRef,
  key: WrappingKey,
  reason: string,
): string {
  const keyId = key.id === null ? 'unparsed' : JSON.stringify(key.id);
  return `${command}: ${counted} card ${card.id} tenant ${card.tenantId} key ${keyId}: ${reason}`;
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

/** Counts stored cards by the key that wrapped them and decrypts each one it can. */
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
    const key = vault.wrappingKey(card.vaultRef);
    report[key.state] += 1;
    if (key.state === 'unknown') {
      if (key.id !== null) unknownKeyIds.add(key.id);
      err(cardLine('verify-keys', 'unknown', card, key, unknownKeyReason(key)));
      continue;
    }
    try {
      await vault.verify(panInput(card));
      failuresInARow = 0;
    } catch (cause) {
      report.unreadable += 1;
      err(cardLine('verify-keys', 'unreadable', card, key, failureReason(cause)));
      failuresInARow += 1;
      if (failuresInARow === MAX_FAILURES_IN_A_ROW) break;
    }
  }
  const stopped = failuresInARow === MAX_FAILURES_IN_A_ROW;
  if (stopped) err(stopLine('verify-keys', 'decrypt'));
  out(reportLine({ ...report, unknownKeyIds: [...unknownKeyIds].sort() }, stopped));
  return report.unknown + report.unreadable > 0 ? 1 : 0;
}

/** Moves cards wrapped by a previous key to the current one. Safe to run again. */
async function rewrapKeys({ store, vault, out, err }: KeyDeps): Promise<number> {
  const report = { command: 'rewrap-keys', total: 0, rewrapped: 0, current: 0, failed: 0 };
  let failuresInARow = 0;
  for await (const card of storedCards(store)) {
    report.total += 1;
    const key = vault.wrappingKey(card.vaultRef);
    if (key.state === 'current') {
      report.current += 1;
      continue;
    }
    const failed = (reason: string) => {
      report.failed += 1;
      err(cardLine('rewrap-keys', 'failed', card, key, reason));
    };
    if (key.state === 'unknown') {
      failed(unknownKeyReason(key));
      continue;
    }
    try {
      const { vaultRef } = await vault.rewrap(card.vaultRef);
      await vault.verify(panInput(card, vaultRef));
      // The key service answered, whatever becomes of the swap.
      failuresInARow = 0;
      const replaced = await store.replaceCardVaultRef(
        card.tenantId,
        card.id,
        card.vaultRef,
        vaultRef,
      );
      if (replaced) report.rewrapped += 1;
      else failed('the stored reference changed during the run');
    } catch (cause) {
      failed(failureReason(cause));
      failuresInARow += 1;
      if (failuresInARow === MAX_FAILURES_IN_A_ROW) break;
    }
  }
  const stopped = failuresInARow === MAX_FAILURES_IN_A_ROW;
  if (stopped) err(stopLine('rewrap-keys', 'rewrap'));
  out(reportLine(report, stopped));
  return report.failed > 0 ? 1 : 0;
}

/** Runs the retention purge once, the same one the server runs every day. */
async function purge({ store, audit, now, retention, out }: AdminDeps): Promise<number> {
  const counts = await purgeExpired({ store, audit }, now(), retention);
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
