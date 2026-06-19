import type { CapturedPaymentMethod, CollectionSection } from './iframe.js';

/**
 * Public SDK surface types. These mirror the legacy `@nekuda/wallet` component prop
 * shapes exactly so consuming apps can swap the import with minimal changes.
 */

export interface SuccessCallbackInfo {
  message: string;
  details?: unknown;
}

export interface ErrorCallbackInfo {
  validationError?: { invalidFields: string[]; userMessage: string };
  apiError?: { userMessage: string; errorCode?: string };
}

export interface LockboxProviderProps {
  publicKey: string;
  userId: string;
  onSuccess?: (info: SuccessCallbackInfo) => void;
  onError?: (info: ErrorCallbackInfo) => void;
  debug?: boolean;
}

export interface CollectFormProps {
  visibleSections?: CollectionSection[];
  defaultValues?: { email?: string };
  onSuccess?: (data: { paymentMethod?: CapturedPaymentMethod }) => void;
  onError?: (error: Error) => void;
  labels?: { submitButton?: string; submitButtonProcessing?: string };
  styles?: Record<string, unknown>;
}

export interface CvvCollectorProps {
  cardId: string;
  last4: string;
  brand: string;
  holderName?: string;
  /** "MM/YY" */
  expiry: string;
  cvvAvailableUntil?: string;
  onSuccess?: () => void;
  onError?: (error: Error) => void;
}

/** A saved card as surfaced by `useLockbox().payments.list`. */
export interface WalletPaymentMethod {
  id: string;
  lastFourDigits: string;
  cardType: string;
  cardHolderName?: string | null;
  /** "MM/YY" */
  expiryDate: string;
  isDefault: boolean;
  isCvvValid: boolean;
  cvvAvailableUntil?: string | null;
}

export interface UseLockboxResult {
  payments: {
    isLoading: boolean;
    isPending: boolean;
    error: Error | null;
    list: WalletPaymentMethod[];
    delete: (cardId: string) => Promise<void>;
    setDefault: (cardId: string, options?: { onError?: (err: Error) => void }) => void;
  };
}
