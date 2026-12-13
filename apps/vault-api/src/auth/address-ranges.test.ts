import { describe, expect, it } from 'vitest';
import { addressInRanges, isAddressRange } from './address-ranges.js';

describe('isAddressRange', () => {
  it('accepts an address and an address with a prefix length, IPv4 and IPv6', () => {
    for (const range of [
      '203.0.113.0/24',
      '203.0.113.7',
      '203.0.113.7/32',
      '0.0.0.0/0',
      '2001:db8::/32',
      '2001:db8::1',
      '::1/128',
      '::/0',
    ]) {
      expect({ range, valid: isAddressRange(range) }).toEqual({ range, valid: true });
    }
  });

  it('refuses whatever is not an address range', () => {
    for (const range of [
      '',
      'example.com',
      '203.0.113.0/33',
      '2001:db8::/129',
      '203.0.113.0/',
      '203.0.113.0/-1',
      '203.0.113.0/024',
      '203.0.113.0/2 4',
      '203.0.113.0/24/1',
      '203.0.113/24',
      ' 203.0.113.0/24',
      '203.0.113.0/24,198.51.100.0/24',
      'fe80::1%eth0',
      '/24',
    ]) {
      expect({ range, valid: isAddressRange(range) }).toEqual({ range, valid: false });
    }
  });
});

describe('addressInRanges', () => {
  const ranges = ['203.0.113.0/24', '198.51.100.7', '2001:db8::/32'];

  it('finds an IPv4 address in an IPv4 range and not outside it', () => {
    expect(addressInRanges('203.0.113.1', ranges)).toBe(true);
    expect(addressInRanges('203.0.113.255', ranges)).toBe(true);
    expect(addressInRanges('203.0.114.1', ranges)).toBe(false);
    expect(addressInRanges('192.0.2.1', ranges)).toBe(false);
  });

  it('takes a range without a prefix length as that one address', () => {
    expect(addressInRanges('198.51.100.7', ranges)).toBe(true);
    expect(addressInRanges('198.51.100.8', ranges)).toBe(false);
    expect(addressInRanges('2001:db8::1', ['2001:db8::1'])).toBe(true);
    expect(addressInRanges('2001:db8::2', ['2001:db8::1'])).toBe(false);
  });

  it('finds an IPv6 address in an IPv6 range and not outside it', () => {
    expect(addressInRanges('2001:db8:1::5', ranges)).toBe(true);
    expect(addressInRanges('2001:db9::5', ranges)).toBe(false);
  });

  it('matches an IPv4-mapped IPv6 address against an IPv4 range', () => {
    expect(addressInRanges('::ffff:203.0.113.9', ranges)).toBe(true);
    expect(addressInRanges('::ffff:cb00:7109', ranges)).toBe(true);
    expect(addressInRanges('::ffff:192.0.2.1', ranges)).toBe(false);
  });

  it('finds no address in an empty list', () => {
    expect(addressInRanges('203.0.113.1', [])).toBe(false);
    expect(addressInRanges('::1', [])).toBe(false);
  });

  it('skips an entry that is not an address range and still reads the others', () => {
    expect(() => addressInRanges('203.0.113.1', ['not-a-range', '203.0.113.0/33'])).not.toThrow();
    expect(addressInRanges('203.0.113.1', ['not-a-range', '203.0.113.0/33'])).toBe(false);
    expect(addressInRanges('203.0.113.1', ['not-a-range', '203.0.113.0/24'])).toBe(true);
  });

  it('finds nothing for a value that is not an address', () => {
    for (const address of ['', 'localhost', '203.0.113', '203.0.113.1/24']) {
      expect(addressInRanges(address, ['0.0.0.0/0', '::/0'])).toBe(false);
    }
  });
});
