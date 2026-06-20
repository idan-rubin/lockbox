import { randomUUID } from 'node:crypto';
import type {
  CreateMandateRequest,
  CreateMandateResponse,
  PaymentMethod,
  RequestRevealTokenResponse,
  RevealCardDetailsResponse,
  SubmitCvvResponse,
  TokenizeRequest,
  TokenizeResponse,
} from '@lockbox/types';
import { generateRevealToken, hashRevealToken } from './auth/reveal-token.js';
import { detectBrand, formatExpiry, last4, luhnValid, normalizePan, parseExpiry } from './card.js';
import type { Clock } from './clock.js';
import { cvvKey, type CvvStore } from './cvv/store.js';
import { Errors } from './errors.js';
import type { CardRecord, MandateRecord, RevealTokenRecord, Store } from './store/types.js';
import type { VaultProvider } from './vault/provider.js';

const panAad = (tenantId: string, cardId: string) => `${tenantId}:${cardId}:pan`;
const cvvAad = (tenantId: string, cardId: string) => `${tenantId}:${cardId}:cvv`;

export interface VaultServiceDeps {
  store: Store;
  vault: VaultProvider;
  cvv: CvvStore;
  clock: Clock;
  cvvTtlMinutes: number;
  revealTokenTtlSeconds: number;
}

export class VaultService {
  constructor(private readonly deps: VaultServiceDeps) {}

  // --- Mandates ---

  async createMandate(
    tenantId: string,
    userId: string,
    body: CreateMandateRequest,
  ): Promise<CreateMandateResponse> {
    const createdAt = this.deps.clock();
    const record: MandateRecord = {
      id: randomUUID(),
      tenantId,
      userId,
      product: body.product,
      price: String(body.price),
      currency: body.currency,
      merchant: body.merchant,
      merchantLink: body.merchant_link,
      productDescription: body.product_description,
      mode: body.mode,
      requestId: randomUUID(),
      createdAt,
    };
    await this.deps.store.insertMandate(record);
    return {
      mandate_id: record.id,
      request_id: record.requestId,
      created_at: createdAt.toISOString(),
    };
  }

  // --- Reveal flow ---

  async requestRevealToken(
    tenantId: string,
    userId: string,
    mandateId: string,
  ): Promise<RequestRevealTokenResponse> {
    const mandate = await this.deps.store.getMandate(tenantId, mandateId);
    if (!mandate || mandate.userId !== userId) {
      throw Errors.mandateNotFound();
    }
    const card = await this.deps.store.getDefaultCard(tenantId, userId);
    if (!card) {
      throw Errors.cardNotFound();
    }
    const now = this.deps.clock();
    const session = await this.deps.cvv.get(cvvKey(tenantId, card.id), now);
    if (!session) {
      throw Errors.cvvExpired();
    }

    const { token, tokenHash } = generateRevealToken();
    const expiresAt = new Date(now.getTime() + this.deps.revealTokenTtlSeconds * 1000);
    const record: RevealTokenRecord = {
      tokenHash,
      tenantId,
      userId,
      mandateId,
      cardId: card.id,
      expiresAt,
      consumedAt: null,
      createdAt: now,
    };
    await this.deps.store.insertRevealToken(record);
    return { reveal_token: token, expires_at: expiresAt.toISOString() };
  }

  async revealCardDetails(userId: string, token: string): Promise<RevealCardDetailsResponse> {
    const tokenHash = hashRevealToken(token);
    const now = this.deps.clock();
    // Atomically consume the single-use token so concurrent reveals cannot both succeed.
    const record = await this.deps.store.consumeRevealToken(tokenHash, userId, now);
    if (!record) {
      const existing = await this.deps.store.getRevealToken(tokenHash);
      if (!existing || existing.userId !== userId) throw Errors.revealTokenInvalid();
      if (existing.consumedAt) throw Errors.revealTokenConsumed();
      throw Errors.revealTokenExpired();
    }

    const card = await this.deps.store.getCardByIdForTenant(record.tenantId, record.cardId);
    if (!card) {
      throw Errors.cardNotFound();
    }
    const session = await this.deps.cvv.get(cvvKey(record.tenantId, card.id), now);
    if (!session) {
      throw Errors.cvvExpired();
    }

    const pan = await this.deps.vault.reveal({
      tenantId: record.tenantId,
      vaultRef: card.vaultRef,
      aad: panAad(record.tenantId, card.id),
    });
    const cvv = await this.deps.vault.reveal({
      tenantId: record.tenantId,
      vaultRef: session.vaultRef,
      aad: cvvAad(record.tenantId, card.id),
    });

    return {
      card_number: pan.value,
      card_exp: formatExpiry(card.expMonth, card.expYear),
      card_cvv: cvv.value,
      card_holder: card.cardholderName ?? '',
      email: card.email,
      zip_code: card.billingZip,
      billing_address: card.billingLine1,
      city: card.billingCity,
      state: card.billingState,
    };
  }

  // --- Card management (hosted-fields / public scope) ---

  async tokenizeCard(
    tenantId: string,
    userId: string,
    body: TokenizeRequest,
  ): Promise<TokenizeResponse> {
    const pan = normalizePan(body.card_number);
    if (!luhnValid(pan)) {
      throw Errors.validation('Invalid card number');
    }
    let expMonth: number;
    let expYear: number;
    try {
      const parsed = parseExpiry(body.card_exp);
      expMonth = parsed.month;
      expYear = parsed.year;
    } catch {
      throw Errors.validation('Invalid card expiry');
    }

    const cardId = randomUUID();
    const now = this.deps.clock();
    const { vaultRef } = await this.deps.vault.store({
      tenantId,
      classification: 'pan',
      value: pan,
      aad: panAad(tenantId, cardId),
    });

    const existing = await this.deps.store.listActiveCards(tenantId, userId);
    const isDefault = existing.length === 0;
    const card: CardRecord = {
      id: cardId,
      tenantId,
      userId,
      vaultRef,
      last4: last4(pan),
      brand: detectBrand(pan),
      expMonth,
      expYear,
      cardholderName: body.card_holder || null,
      email: body.email ?? null,
      billingLine1: body.billing?.line1 ?? null,
      billingCity: body.billing?.city ?? null,
      billingState: body.billing?.state ?? null,
      billingZip: body.billing?.zip_code ?? null,
      billingCountry: body.billing?.country ?? null,
      isDefault,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    };
    await this.deps.store.insertCard(card);
    if (isDefault) {
      await this.deps.store.setDefaultCard(tenantId, userId, cardId);
    }
    if (body.cvv) {
      await this.storeCvv(tenantId, cardId, body.cvv, now);
    }

    return {
      paymentMethod: {
        id: cardId,
        cardType: card.brand,
        lastFourDigits: card.last4,
        expiryDate: formatExpiry(expMonth, expYear),
      },
    };
  }

  async submitCvv(
    tenantId: string,
    userId: string,
    cardId: string,
    cvvValue: string,
  ): Promise<SubmitCvvResponse> {
    const card = await this.deps.store.getCard(tenantId, userId, cardId);
    if (!card) {
      throw Errors.cardNotFound();
    }
    const expiresAt = await this.storeCvv(tenantId, cardId, cvvValue, this.deps.clock());
    return { cvvAvailableUntil: expiresAt.toISOString() };
  }

  async listPaymentMethods(tenantId: string, userId: string): Promise<PaymentMethod[]> {
    const cards = await this.deps.store.listActiveCards(tenantId, userId);
    const now = this.deps.clock();
    const result: PaymentMethod[] = [];
    for (const card of cards) {
      const session = await this.deps.cvv.get(cvvKey(tenantId, card.id), now);
      result.push(toPaymentMethod(card, session?.expiresAt ?? null));
    }
    return result;
  }

  async deleteCard(tenantId: string, userId: string, cardId: string): Promise<void> {
    const card = await this.deps.store.getCard(tenantId, userId, cardId);
    if (!card) {
      throw Errors.cardNotFound();
    }
    // Crypto-shred: remove the PAN and any transient CVV from the vault, then drop our stored
    // references. For the envelope provider, deactivateCard clearing vault_ref destroys the
    // wrapped DEK, so the retained ciphertext is unrecoverable.
    const key = cvvKey(tenantId, card.id);
    const session = await this.deps.cvv.get(key, this.deps.clock());
    if (session) {
      await this.deps.vault.delete({ tenantId, vaultRef: session.vaultRef });
    }
    await this.deps.cvv.delete(key);
    await this.deps.vault.delete({ tenantId, vaultRef: card.vaultRef });
    await this.deps.store.deactivateCard(tenantId, userId, cardId);
  }

  async setDefaultCard(tenantId: string, userId: string, cardId: string): Promise<void> {
    const card = await this.deps.store.getCard(tenantId, userId, cardId);
    if (!card) {
      throw Errors.cardNotFound();
    }
    await this.deps.store.setDefaultCard(tenantId, userId, cardId);
  }

  private async storeCvv(
    tenantId: string,
    cardId: string,
    cvvValue: string,
    now: Date,
  ): Promise<Date> {
    const key = cvvKey(tenantId, cardId);
    const ttlSeconds = this.deps.cvvTtlMinutes * 60;
    const previous = await this.deps.cvv.get(key, now);
    if (previous) {
      await this.deps.vault.delete({ tenantId, vaultRef: previous.vaultRef });
    }
    const { vaultRef } = await this.deps.vault.store({
      tenantId,
      classification: 'cvv',
      value: cvvValue,
      aad: cvvAad(tenantId, cardId),
      ttlSeconds,
    });
    return this.deps.cvv.put(key, vaultRef, ttlSeconds, now);
  }
}

function toPaymentMethod(card: CardRecord, cvvExpiresAt: Date | null): PaymentMethod {
  return {
    id: card.id,
    lastFourDigits: card.last4,
    cardType: card.brand,
    cardHolderName: card.cardholderName,
    expiryDate: formatExpiry(card.expMonth, card.expYear),
    isDefault: card.isDefault,
    isCvvValid: cvvExpiresAt !== null,
    cvvAvailableUntil: cvvExpiresAt ? cvvExpiresAt.toISOString() : null,
  };
}
