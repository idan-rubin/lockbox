const DEFAULT_API = 'http://localhost:8080';
const DEFAULT_ALLOWED = 'http://localhost:3000';

const rawApiUrl = import.meta.env.VITE_VAULT_API_URL ?? DEFAULT_API;
const rawAllowed = import.meta.env.VITE_ALLOWED_ORIGINS ?? DEFAULT_ALLOWED;

const isHttps = (url: string) => url.startsWith('https://');

if (import.meta.env.PROD) {
  if (!import.meta.env.VITE_VAULT_API_URL || !import.meta.env.VITE_ALLOWED_ORIGINS) {
    throw new Error(
      'VITE_VAULT_API_URL and VITE_ALLOWED_ORIGINS are required for production builds',
    );
  }
  if (!isHttps(rawApiUrl) || !rawAllowed.split(',').every((o) => isHttps(o.trim()))) {
    throw new Error('Production VITE_VAULT_API_URL and VITE_ALLOWED_ORIGINS must be https origins');
  }
}

export const VAULT_API_URL: string = rawApiUrl;

export const ALLOWED_ORIGINS: string[] = rawAllowed
  .split(',')
  .map((origin) => origin.trim())
  .filter((origin) => origin.length > 0);
