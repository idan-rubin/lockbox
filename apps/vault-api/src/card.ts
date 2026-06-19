/** Card metadata helpers. None of these persist or log the PAN. */

export type CardBrand = 'visa' | 'mastercard' | 'amex' | 'discover' | 'diners' | 'jcb' | 'unknown';

/** Strip spaces/dashes from a PAN. */
export function normalizePan(pan: string): string {
  return pan.replace(/[\s-]/g, '');
}

export function last4(pan: string): string {
  return normalizePan(pan).slice(-4);
}

/** Brand detection by IIN/BIN prefix. */
export function detectBrand(pan: string): CardBrand {
  const n = normalizePan(pan);
  if (/^4\d{6,}$/.test(n)) return 'visa';
  if (/^3[47]\d{5,}$/.test(n)) return 'amex';
  if (/^(5[1-5]|222[1-9]|22[3-9]\d|2[3-6]\d{2}|27[01]\d|2720)\d+$/.test(n)) return 'mastercard';
  if (/^6(011|5\d{2}|4[4-9]\d|22\d)\d+$/.test(n)) return 'discover';
  if (/^3(0[0-5]|[68]\d)\d+$/.test(n)) return 'diners';
  if (/^35\d{2}\d+$/.test(n)) return 'jcb';
  return 'unknown';
}

/** Luhn checksum validation. */
export function luhnValid(pan: string): boolean {
  const n = normalizePan(pan);
  if (!/^\d{12,19}$/.test(n)) return false;
  let sum = 0;
  let double = false;
  for (let i = n.length - 1; i >= 0; i -= 1) {
    let digit = n.charCodeAt(i) - 48;
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

export interface ParsedExpiry {
  month: number;
  /** Four-digit year. */
  year: number;
}

/** Parse "MM/YY" or "MM/YYYY" into numeric month + four-digit year. */
export function parseExpiry(exp: string): ParsedExpiry {
  const match = /^(\d{1,2})\s*\/\s*(\d{2}|\d{4})$/.exec(exp.trim());
  if (!match) {
    throw new Error(`Invalid expiry format: expected MM/YY or MM/YYYY`);
  }
  const month = Number(match[1]);
  const rawYear = match[2] as string;
  const year = rawYear.length === 2 ? 2000 + Number(rawYear) : Number(rawYear);
  if (month < 1 || month > 12) {
    throw new Error('Invalid expiry month');
  }
  return { month, year };
}

/** Format numeric month + year into the wire-canonical "MM/YY". */
export function formatExpiry(month: number, year: number): string {
  const mm = String(month).padStart(2, '0');
  const yy = String(year % 100).padStart(2, '0');
  return `${mm}/${yy}`;
}
