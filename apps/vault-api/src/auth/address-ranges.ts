import { BlockList, isIP } from 'node:net';

interface AddressRange {
  address: string;
  prefix: number;
  family: 'ipv4' | 'ipv6';
}

function family(address: string): 'ipv4' | 'ipv6' | null {
  // An address with a zone is one interface's own, never a range a caller is in.
  if (address.includes('%')) return null;
  const version = isIP(address);
  if (version === 0) return null;
  return version === 4 ? 'ipv4' : 'ipv6';
}

/** Reads `address` or `address/prefix`. A bare address is the range of that one address. */
function parseAddressRange(value: string): AddressRange | null {
  const [address = '', prefix, ...rest] = value.split('/');
  const addressFamily = family(address);
  if (addressFamily === null || rest.length > 0) return null;
  const bits = addressFamily === 'ipv4' ? 32 : 128;
  if (prefix === undefined) return { address, prefix: bits, family: addressFamily };
  if (!/^(0|[1-9]\d{0,2})$/.test(prefix) || Number(prefix) > bits) return null;
  return { address, prefix: Number(prefix), family: addressFamily };
}

/** True for an IPv4 or IPv6 address, alone or with a prefix length. */
export function isAddressRange(value: string): boolean {
  return parseAddressRange(value) !== null;
}

/**
 * True when `address` lies in one of `ranges`. An IPv4-mapped IPv6 address is matched against
 * the IPv4 ranges as well. An entry that is not an address range matches nothing.
 */
export function addressInRanges(address: string, ranges: readonly string[]): boolean {
  const addressFamily = family(address);
  if (addressFamily === null) return false;
  const list = new BlockList();
  for (const range of ranges) {
    const parsed = parseAddressRange(range);
    if (parsed) list.addSubnet(parsed.address, parsed.prefix, parsed.family);
  }
  return list.check(address, addressFamily);
}
