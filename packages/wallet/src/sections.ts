import type { CollectionSection as Section } from '@lockbox/types';

/** Section enum mirroring the legacy SDK (e.g. `CollectionSection.Payment === 'payment'`). */
export const CollectionSection = {
  Contact: 'contact',
  Payment: 'payment',
  Billing: 'billing',
} as const;

/** Default to the payment section when the caller doesn't specify any. */
export function resolveSections(sections?: Section[]): Section[] {
  return sections && sections.length > 0 ? sections : ['payment'];
}
