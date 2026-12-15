import { z } from 'zod';
import { flushAdminAudits, recordAdminEvent } from '../audit/admin.js';
import { RESERVATION_MIN_AGE_MINUTES } from '../store/types.js';
import type { AdminDeps } from './commands.js';
import { optionValues, uuid } from './options.js';

export const RESERVATION_USAGE = [
  'list-card-reservations --tenant <uuid>',
  'release-card-reservation --tenant <uuid> --card-id <uuid> --confirm-provider-clean',
];

type ReservationInput =
  | { command: 'list-card-reservations'; tenantId: string }
  | { command: 'release-card-reservation'; tenantId: string; cardId: string };

export type ReservationCommand = ReservationInput['command'];

export function isReservationCommand(command: string | undefined): command is ReservationCommand {
  return command === 'list-card-reservations' || command === 'release-card-reservation';
}

const text = { type: 'string' } as const;
const releaseInput = z.strictObject({
  tenant: uuid,
  'card-id': uuid,
  'confirm-provider-clean': z.literal(true),
});

export function parseReservationCommand(
  command: ReservationCommand,
  args: readonly string[],
): ReservationInput | null {
  if (command === 'list-card-reservations') {
    const values = optionValues({ tenant: text }, args);
    const tenant = uuid.safeParse(values?.tenant);
    return tenant.success ? { command, tenantId: tenant.data } : null;
  }
  const values = optionValues(
    {
      tenant: text,
      'card-id': text,
      'confirm-provider-clean': { type: 'boolean' },
    },
    args,
  );
  const parsed = releaseInput.safeParse(values);
  if (!parsed.success) return null;
  return { command, tenantId: parsed.data.tenant, cardId: parsed.data['card-id'] };
}

export async function runReservationCommand(
  input: ReservationInput,
  deps: AdminDeps,
): Promise<number> {
  const { store, audit, now, out, err } = deps;
  const { command, tenantId } = input;
  if (input.command === 'list-card-reservations') {
    const slots = await store.listCardReservations(tenantId);
    await recordAdminEvent(
      audit,
      'card_reservations_listed',
      tenantId,
      `count=${slots.length}`,
      now(),
    );
    for (const { id, createdAt } of slots) {
      out(JSON.stringify({ tenantId, cardId: id, createdAt }));
    }
    return 0;
  }

  const { cardId } = input;
  const { changed } = await store.applyAdminChange(
    { event: 'card_reservation_released', tenantId, cardId },
    now(),
  );
  if (!(await flushAdminAudits(deps, tenantId))) {
    err(`${command}: audit delivery pending for tenant ${tenantId}`);
    return 1;
  }
  if (!changed) {
    err(
      `${command}: no matching unsaved reservation older than ${RESERVATION_MIN_AGE_MINUTES} minutes`,
    );
    return 1;
  }
  out(JSON.stringify({ command, tenantId, cardId }));
  return 0;
}
