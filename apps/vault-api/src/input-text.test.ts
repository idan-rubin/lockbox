import { describe, expect, it } from 'vitest';
import { buildTestApp, createMandate, tokenize } from './test-helpers.js';

const INVALID = { error: { code: 'validation_error', message: 'Invalid request' } };

describe('control characters in text sent by a caller', () => {
  it('answers 400 to a card whose text fields carry a newline or a tab, and stores nothing', async () => {
    const { app, store } = await buildTestApp();
    for (const overrides of [
      { card_holder: 'Test Cardholder\nsecond line' },
      { email: 'cardholder@example.com\r\n' },
      { billing: { line1: '1 Example Street\tSuite 2' } },
      { billing: { zip_code: '94105\u0000' } },
    ]) {
      const res = await tokenize(app, overrides);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual(INVALID);
    }
    expect(await store.listActiveCards('tenant-a', 'user-1')).toEqual([]);
  });

  it('answers 400 to a mandate whose text fields carry a newline or a tab', async () => {
    const { app } = await buildTestApp();
    for (const overrides of [
      { product: 'Donation\nsecond line' },
      { merchant: 'example.org\u001b[2J' },
      { merchant_link: 'https://example.org/\npath' },
      { product_description: 'Monthly\tdonation' },
      { currency: 'USD\n' },
    ]) {
      const res = await createMandate(app, overrides);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual(INVALID);
    }
  });
});
