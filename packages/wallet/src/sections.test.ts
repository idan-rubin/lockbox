import { describe, expect, it } from 'vitest';
import { CollectionSection, resolveSections } from './sections.js';

describe('CollectionSection', () => {
  it('mirrors the legacy enum values', () => {
    expect(CollectionSection.Contact).toBe('contact');
    expect(CollectionSection.Payment).toBe('payment');
    expect(CollectionSection.Billing).toBe('billing');
  });

  it('defaults to the payment section', () => {
    expect(resolveSections()).toEqual(['payment']);
    expect(resolveSections([])).toEqual(['payment']);
    expect(resolveSections(['contact', 'payment'])).toEqual(['contact', 'payment']);
  });
});
