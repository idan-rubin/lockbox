// The image supplies these two values in the uncached HTML. Vite can still
// serve the fields directly for development and standalone builds.
const api = document.querySelector<HTMLMetaElement>('meta[name="lockbox-api"]')?.content;
const origins = document.querySelector<HTMLMetaElement>('meta[name="lockbox-origins"]')?.content;
const runtime = Boolean(api || origins);
const rawApi = runtime
  ? api
  : (import.meta.env.VITE_VAULT_API_URL ?? (import.meta.env.DEV ? 'http://localhost:8080' : ''));
const rawOrigins = runtime
  ? origins
  : (import.meta.env.VITE_ALLOWED_ORIGINS ?? (import.meta.env.DEV ? 'http://localhost:3000' : ''));

if (!rawApi || !rawOrigins) {
  throw new Error('VITE_VAULT_API_URL and VITE_ALLOWED_ORIGINS are required');
}

function loopback(host: string) {
  return host === 'localhost' || host === '127.0.0.1';
}

function usableOrigin(value: string): string | undefined {
  const url = new URL(value);
  const local = loopback(url.hostname) && url.protocol === 'http:';
  const defaultPort = url.protocol === 'https:' ? '443' : '80';
  if (
    (url.protocol !== 'https:' && !local) ||
    (value !== url.origin && (url.port || value !== `${url.origin}:${defaultPort}`))
  ) {
    throw new Error('Expected a plain HTTPS origin or a local development origin');
  }
  // A shared configuration can list both HTTPS apps and local development apps.
  // Only fields served on loopback may communicate with HTTP loopback origins.
  if (local && !loopback(location.hostname)) return undefined;
  return url.origin;
}

const vault = usableOrigin(rawApi);
if (!vault) throw new Error('VITE_VAULT_API_URL must use HTTPS when fields are not on loopback');
export const VAULT_API_URL = vault;
export const ALLOWED_ORIGINS = rawOrigins
  .split(',')
  .map(usableOrigin)
  .filter((url) => url !== undefined);
if (ALLOWED_ORIGINS.length === 0) {
  throw new Error(
    'VITE_ALLOWED_ORIGINS must include an HTTPS origin when fields are not on loopback',
  );
}
