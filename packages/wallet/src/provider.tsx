'use client';

import type {
  ErrorCallbackInfo,
  SuccessCallbackInfo,
  UseLockboxResult,
  WalletPaymentMethod,
} from '@lockbox/types';
import { LockboxClient } from '@lockbox/wallet-core';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';

const DEFAULT_FIELDS_URL = 'http://localhost:5173';
const DEFAULT_API_URL = 'http://localhost:8080';

export interface LockboxProviderProps {
  userId: string;
  /** Mints a server-bound session token via your backend (which holds the secret key). */
  getClientToken: () => Promise<string>;
  /** Origin serving the hosted fields. */
  fieldsUrl?: string;
  /** Vault API base URL. */
  apiUrl?: string;
  /** Retained for API compatibility; auth is via the session token, not this key. */
  publicKey?: string;
  onSuccess?: (info: SuccessCallbackInfo) => void;
  onError?: (info: ErrorCallbackInfo) => void;
  debug?: boolean;
  children: ReactNode;
}

interface LockboxContextValue {
  fieldsUrl: string;
  getClientToken: () => Promise<string>;
  client: LockboxClient;
  payments: UseLockboxResult['payments'];
  refresh: () => void;
  onSuccess?: (info: SuccessCallbackInfo) => void;
  onError?: (info: ErrorCallbackInfo) => void;
}

const LockboxContext = createContext<LockboxContextValue | null>(null);

export function LockboxProvider(props: LockboxProviderProps) {
  const { getClientToken, onSuccess, onError, children } = props;
  const fieldsUrl = props.fieldsUrl ?? DEFAULT_FIELDS_URL;
  const apiUrl = props.apiUrl ?? DEFAULT_API_URL;

  const client = useMemo(
    () => new LockboxClient({ apiUrl, getToken: getClientToken }),
    [apiUrl, getClientToken],
  );

  const [list, setList] = useState<WalletPaymentMethod[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isPending, setIsPending] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const refresh = useCallback(() => {
    setIsLoading(true);
    void client
      .listPaymentMethods()
      .then((methods) => {
        setList(methods);
        setError(null);
      })
      .catch((e: unknown) => {
        setError(e instanceof Error ? e : new Error('Failed to load saved cards'));
      })
      .finally(() => {
        setIsLoading(false);
      });
  }, [client]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const remove = useCallback(
    async (cardId: string): Promise<void> => {
      setIsPending(true);
      try {
        await client.deleteCard(cardId);
        refresh();
      } finally {
        setIsPending(false);
      }
    },
    [client, refresh],
  );

  const setDefault = useCallback(
    (cardId: string, options?: { onError?: (e: Error) => void }): void => {
      setIsPending(true);
      void client
        .setDefault(cardId)
        .then(() => {
          refresh();
        })
        .catch((e: unknown) => {
          options?.onError?.(e instanceof Error ? e : new Error('Failed to set default card'));
        })
        .finally(() => {
          setIsPending(false);
        });
    },
    [client, refresh],
  );

  const payments = useMemo<UseLockboxResult['payments']>(
    () => ({ isLoading, isPending, error, list, delete: remove, setDefault }),
    [isLoading, isPending, error, list, remove, setDefault],
  );

  const value = useMemo<LockboxContextValue>(
    () => ({ fieldsUrl, getClientToken, client, payments, refresh, onSuccess, onError }),
    [fieldsUrl, getClientToken, client, payments, refresh, onSuccess, onError],
  );

  return <LockboxContext.Provider value={value}>{children}</LockboxContext.Provider>;
}

export function useLockboxContext(): LockboxContextValue {
  const ctx = useContext(LockboxContext);
  if (!ctx) {
    throw new Error('useLockbox must be used within a LockboxProvider');
  }
  return ctx;
}

export function useLockbox(): UseLockboxResult {
  return { payments: useLockboxContext().payments };
}
