/** Minimal, dependency-free card helpers kept local to the iframe (no shared imports). */

export function normalize(value: string): string {
  return value.replace(/[\s-]/g, '');
}

export function detectBrand(pan: string): string {
  const n = normalize(pan);
  if (/^4/.test(n)) return 'visa';
  if (/^3[47]/.test(n)) return 'amex';
  if (/^(5[1-5]|2[2-7])/.test(n)) return 'mastercard';
  if (/^6/.test(n)) return 'discover';
  return 'card';
}

export function luhnValid(pan: string): boolean {
  const n = normalize(pan);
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

export function isValidExpiry(value: string): boolean {
  return /^(0[1-9]|1[0-2])\s*\/\s*(\d{2}|\d{4})$/.test(value.trim());
}

export function isValidCvv(value: string): boolean {
  return /^\d{3,4}$/.test(value.trim());
}
