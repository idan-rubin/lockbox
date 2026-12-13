import { describe, expect, it } from 'vitest';
import {
  apiError,
  createMandateRequestSchema,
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

describe('mandate request text fields', () => {
  const VALID = {
    product: 'Example product',
    price: 12.5,
    currency: 'USD',
    merchant: 'Example Shop',
    merchant_link: 'https://shop.example.com/item',
    product_description: 'An example product – größe M',
  };

  it('accepts printable text, also outside ASCII', () => {
    expect(createMandateRequestSchema.safeParse(VALID).success).toBe(true);
  });

  it.each(['product', 'currency', 'merchant', 'merchant_link', 'product_description'] as const)(
    'rejects a control character in %s',
    (field) => {
      // Category Cc: newline, tab and NUL among the C0 controls, DEL and the C1 controls.
      for (const character of ['\n', '\r', '\t', '\u0000', '\u001b', '\u007f', '\u0085']) {
        const text = VALID[field].slice(0, -2) + character + VALID[field].slice(-2);
        const result = createMandateRequestSchema.safeParse({ ...VALID, [field]: text });
        expect(result.success).toBe(false);
        expect(result.error?.issues.map((issue) => [issue.path, issue.message])).toContainEqual([
          [field],
          'must not contain control characters',
        ]);
      }
    },
  );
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
