import type { SubmitCvvResponse, TokenizeRequest, TokenizeResponse } from '@lockbox/types';
import { VAULT_API_URL } from './config.js';

export interface Auth {
  publicKey: string;
  userId: string;
}

function headers(auth: Auth): HeadersInit {
  return {
    'content-type': 'application/json',
    'x-public-key': auth.publicKey,
    'x-user-id': auth.userId,
  };
}

async function readJson<T>(res: Response): Promise<T> {
  const data: unknown = await res.json();
  return data as T;
}

async function failure(res: Response): Promise<Error> {
  try {
    const body = await readJson<{ error?: { code?: string; message?: string } }>(res);
    return new Error(body.error?.message ?? body.error?.code ?? `Request failed (${res.status})`);
  } catch {
    return new Error(`Request failed (${res.status})`);
  }
}

export async function tokenize(auth: Auth, body: TokenizeRequest): Promise<TokenizeResponse> {
  const res = await fetch(`${VAULT_API_URL}/api/iframe/tokenize`, {
    method: 'POST',
    headers: headers(auth),
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await failure(res);
  return readJson<TokenizeResponse>(res);
}

export async function submitCvv(
  auth: Auth,
  cardId: string,
  cvv: string,
): Promise<SubmitCvvResponse> {
  const res = await fetch(`${VAULT_API_URL}/api/iframe/cvv`, {
    method: 'POST',
    headers: headers(auth),
    body: JSON.stringify({ cardId, cvv }),
  });
  if (!res.ok) throw await failure(res);
  return readJson<SubmitCvvResponse>(res);
}
