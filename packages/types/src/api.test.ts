import { describe, expect, it } from 'vitest';
import {
  apiError,
  createMandateResponseSchema,
  isLockboxMessage,
  LockboxErrorCode,
  paymentMethodSchema,
  revealCardDetailsResponseSchema,
  tokenizeResponseSchema,
} from './index.js';

describe('vault api contract', () => {
  it('accepts a reveal payload in the legacy wire shape', () => {
    const parsed = revealCardDetailsResponseSchema.parse({
      card_number: '4242424242424242',
      card_exp: '12/30',
      card_cvv: '123',
      card_holder: 'Jane Doe',
      email: 'jane@example.com',
      zip_code: '94105',
    });
    expect(parsed.card_number).toBe('4242424242424242');
    expect(parsed.card_exp).toBe('12/30');
  });

  it('accepts a payment-method list item', () => {
    const pm = paymentMethodSchema.parse({
      id: 'pm_1',
      lastFourDigits: '4242',
      cardType: 'visa',
      expiryDate: '12/30',
      isDefault: true,
      isCvvValid: false,
    });
    expect(pm.lastFourDigits).toBe('4242');
  });

  it('accepts a mandate response with nullable fields', () => {
    const m = createMandateResponseSchema.parse({
      mandate_id: 'mnd_1',
      request_id: null,
      created_at: null,
    });
    expect(m.mandate_id).toBe('mnd_1');
  });

  it('accepts a tokenize response (non-sensitive metadata only)', () => {
    const t = tokenizeResponseSchema.parse({
      paymentMethod: { id: 'pm_1', cardType: 'visa', lastFourDigits: '4242', expiryDate: '12/30' },
    });
    expect(t.paymentMethod.id).toBe('pm_1');
  });
});

describe('error envelope', () => {
  it('builds the cvv_expired envelope clients branch on', () => {
    expect(apiError(LockboxErrorCode.CvvExpired, 'CVV expired. Please re-enter CVV.')).toEqual({
      error: { code: 'cvv_expired', message: 'CVV expired. Please re-enter CVV.' },
    });
  });
});

describe('postMessage guard', () => {
  it('accepts a well-formed envelope and rejects junk', () => {
    expect(
      isLockboxMessage({
        source: 'lockbox',
        type: 'lockbox_iframe_ready',
        channelId: 'c1',
        payload: {},
      }),
    ).toBe(true);
    expect(isLockboxMessage({ source: 'evil', type: 'x', channelId: 'c1' })).toBe(false);
    expect(isLockboxMessage(null)).toBe(false);
  });
});
