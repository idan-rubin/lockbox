const DEFAULT_API = 'http://localhost:8080';
const DEFAULT_ALLOWED = 'http://localhost:3000';

export const VAULT_API_URL: string = import.meta.env.VITE_VAULT_API_URL ?? DEFAULT_API;

export const ALLOWED_ORIGINS: string[] = (import.meta.env.VITE_ALLOWED_ORIGINS ?? DEFAULT_ALLOWED)
  .split(',')
  .map((origin) => origin.trim())
  .filter((origin) => origin.length > 0);
