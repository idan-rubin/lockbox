import { describe, expect, it } from 'vitest';
import { detectBrand, isValidCvv, isValidExpiry, luhnValid } from './card.js';

describe('hosted-fields card helpers', () => {
  it('validates Luhn', () => {
    expect(luhnValid('4242424242424242')).toBe(true);
    expect(luhnValid('4242424242424241')).toBe(false);
    expect(luhnValid('1234')).toBe(false);
  });

  it('detects brands', () => {
    expect(detectBrand('4242424242424242')).toBe('visa');
    expect(detectBrand('378282246310005')).toBe('amex');
    expect(detectBrand('5555555555554444')).toBe('mastercard');
  });

  it('validates expiry and cvv', () => {
    expect(isValidExpiry('12/30')).toBe(true);
    expect(isValidExpiry('13/30')).toBe(false);
    expect(isValidCvv('123')).toBe(true);
    expect(isValidCvv('12')).toBe(false);
  });
});
