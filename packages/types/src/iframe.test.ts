import { describe, expect, it } from 'vitest';
import { tokenizeRequestSchema } from './index.js';

const VALID = {
  card_number: '4242424242424242',
  card_exp: '12/30',
  card_holder: 'Test Cardholder',
  email: 'cardholder@example.com',
  billing: {
    line1: '1 Example Street',
    city: 'Example City',
    state: 'CA',
    zip_code: '94105',
    country: 'US',
  },
};

// Unicode category Cc: C0 controls (newline, tab and NUL among them), DEL and C1 controls.
const CONTROL_CHARACTERS = ['\n', '\r', '\t', '\u0000', '\u001b', '\u007f', '\u0085', '\u009f'];

const TEXT_FIELDS = [
  'card_holder',
  'email',
  'billing.line1',
  'billing.city',
  'billing.state',
  'billing.zip_code',
  'billing.country',
];

function withText(path: readonly string[], text: string): unknown {
  const [first = '', second] = path;
  if (second === undefined) return { ...VALID, [first]: text };
  return { ...VALID, billing: { ...VALID.billing, [second]: text } };
}

describe('tokenize request text fields', () => {
  it('accepts printable text, also outside ASCII', () => {
    const request = withText(['card_holder'], 'Tést Cardholder 山田 – O’Example');
    expect(tokenizeRequestSchema.safeParse(request).success).toBe(true);
    expect(tokenizeRequestSchema.safeParse(VALID).success).toBe(true);
  });

  it.each(TEXT_FIELDS)('rejects a control character in %s', (field) => {
    const path = field.split('.');
    for (const character of CONTROL_CHARACTERS) {
      const result = tokenizeRequestSchema.safeParse(withText(path, `Exam${character}ple`));
      expect(result.success).toBe(false);
      // The issue names the field and never repeats what was sent.
      expect(result.error?.issues).toEqual([
        expect.objectContaining({ path, message: 'must not contain control characters' }),
      ]);
    }
  });
});
