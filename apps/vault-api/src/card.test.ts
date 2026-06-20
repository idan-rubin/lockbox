import { describe, expect, it } from 'vitest';
import { detectBrand, formatExpiry, last4, luhnValid, parseExpiry } from './card.js';

describe('card utilities', () => {
  it('detects brands from the IIN', () => {
    expect(detectBrand('4242424242424242')).toBe('visa');
    expect(detectBrand('5555555555554444')).toBe('mastercard');
    expect(detectBrand('378282246310005')).toBe('amex');
    expect(detectBrand('6011111111111117')).toBe('discover');
    expect(detectBrand('9999999999999999')).toBe('unknown');
  });

  it('validates the Luhn checksum', () => {
    expect(luhnValid('4242424242424242')).toBe(true);
    expect(luhnValid('4242424242424241')).toBe(false);
    expect(luhnValid('not-a-card')).toBe(false);
  });

  it('extracts the last four digits ignoring spaces', () => {
    expect(last4('4242 4242 4242 4242')).toBe('4242');
  });

  it('parses and formats expiry to the canonical MM/YY', () => {
    expect(parseExpiry('12/30')).toEqual({ month: 12, year: 2030 });
    expect(parseExpiry('01/2031')).toEqual({ month: 1, year: 2031 });
    expect(formatExpiry(12, 2030)).toBe('12/30');
    expect(formatExpiry(1, 2031)).toBe('01/31');
    expect(() => parseExpiry('13/30')).toThrow();
    expect(() => parseExpiry('garbage')).toThrow();
  });
});
