import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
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
import type { AuditStore, RevealAuditRecord } from './audit/store.js';
import { tokenHashPrefix } from './audit/store.js';
import { generateRevealToken, hashRevealToken } from './auth/reveal-token.js';
import { detectBrand, formatExpiry, last4, luhnValid, normalizePan, parseExpiry } from './card.js';
import type { Clock } from './clock.js';
import { cvvKey, type CvvStore } from './cvv/store.js';
import { Errors } from './errors.js';
import type { CardRecord, MandateRecord, RevealTokenRecord, Store } from './store/types.js';
import type { VaultProvider } from './vault/provider.js';

const panAad = (tenantId: string, cardId: string) => `${tenantId}:${cardId}:pan`;
const cvvAad = (tenantId: string, cardId: string) => `${tenantId}:${cardId}:cvv`;

/** Caller context captured for the audit trail (never contains cardholder data). */
export interface RequestContext {
  ip?: string | null;
  requestId?: string | null;
}

export interface VaultServiceDeps {
  store: Store;
  vault: VaultProvider;
  cvv: CvvStore;
  audit: AuditStore;
  clock: Clock;
  cvvTtlMinutes: number;
  revealTokenTtlSeconds: number;
  logger?: FastifyBaseLogger;
}

export class VaultService {
  constructor(private readonly deps: VaultServiceDeps) {}

  // --- Mandates ---

  async createMandate(
    tenantId: string,
    userId: string,
    body: CreateMandateRequest,
  ): Promise<CreateMandateResponse> {
    let cardId: string | null = null;
    if (body.card_id) {
      const card = await this.deps.store.getCard(tenantId, userId, body.card_id);
      if (!card) {
        throw Errors.cardNotFound();
      }
      cardId = card.id;
    }
    const createdAt = this.deps.clock();
    const record: MandateRecord = {
      id: randomUUID(),
      tenantId,
      userId,
      cardId,
      product: body.product,
      price: body.price.toFixed(2),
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
    ctx: RequestContext = {},
  ): Promise<RequestRevealTokenResponse> {
    const mandate = await this.deps.store.getMandate(tenantId, mandateId);
    if (!mandate || mandate.userId !== userId) {
      throw Errors.mandateNotFound();
    }
    if (mandate.consumedAt) {
      throw Errors.mandateAlreadyUsed();
    }
    const card = mandate.cardId
      ? await this.deps.store.getCard(tenantId, userId, mandate.cardId)
      : await this.deps.store.getDefaultCard(tenantId, userId);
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
    await this.safeAudit({
      tenantId,
      userId,
      mandateId,
      cardId: card.id,
      event: 'reveal_token_minted',
      outcome: 'success',
      tokenHashPrefix: tokenHashPrefix(tokenHash),
      requesterIp: ctx.ip ?? null,
      requestId: ctx.requestId ?? null,
      at: now,
    });
    return { reveal_token: token, expires_at: expiresAt.toISOString() };
  }

  async revealCardDetails(
    userId: string,
    token: string,
    ctx: RequestContext = {},
  ): Promise<RevealCardDetailsResponse> {
    const tokenHash = hashRevealToken(token);
    const now = this.deps.clock();
    // Atomically consume the single-use token so concurrent reveals cannot both succeed.
    const record = await this.deps.store.consumeRevealToken(tokenHash, userId, now);
    if (!record) {
      const existing = await this.deps.store.getRevealToken(tokenHash);
      const err =
        !existing || existing.userId !== userId
          ? Errors.revealTokenInvalid()
          : existing.consumedAt
            ? Errors.revealTokenConsumed()
            : Errors.revealTokenExpired();
      await this.auditFailedReveal(existing, userId, tokenHash, err.code, now, ctx);
      throw err;
    }

    // A consumed single-use token is burned even if the steps below fail: a vault error throws
    // to the catch (audited as failure) and the token is NOT re-armed, preserving single-use.
    let response: RevealCardDetailsResponse;
    try {
      const mandate = await this.deps.store.getMandate(record.tenantId, record.mandateId);
      if (!mandate || mandate.userId !== record.userId) {
        throw Errors.revealTokenInvalid();
      }
      if (mandate.consumedAt) {
        throw Errors.mandateAlreadyUsed();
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
      const claimed = await this.deps.store.consumeMandate(record.tenantId, record.mandateId, now);
      if (!claimed) {
        throw Errors.mandateAlreadyUsed();
      }
      response = {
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
      await this.burnCvv(record.tenantId, card.id, session.vaultRef);
    } catch (err) {
      const reason =
        err instanceof Error ? ((err as { code?: string }).code ?? err.message) : 'error';
      await this.auditFailedReveal(record, userId, tokenHash, reason, now, ctx);
      throw err;
    }

    // Reveal succeeded; audit is best-effort so an audit-store hiccup cannot flip the outcome.
    await this.safeAudit({
      tenantId: record.tenantId,
      userId: record.userId,
      mandateId: record.mandateId,
      cardId: record.cardId,
      event: 'reveal_succeeded',
      outcome: 'success',
      tokenHashPrefix: tokenHashPrefix(tokenHash),
      requesterIp: ctx.ip ?? null,
      requestId: ctx.requestId ?? null,
      at: now,
    });
    return response;
  }

  private async burnCvv(tenantId: string, cardId: string, vaultRef: string): Promise<void> {
    try {
      await this.deps.vault.delete({ tenantId, vaultRef });
    } catch (err) {
      this.deps.logger?.warn({ err }, 'cvv_vault_delete_failed');
    }
    try {
      await this.deps.cvv.delete(cvvKey(tenantId, cardId));
    } catch (err) {
      this.deps.logger?.warn({ err }, 'cvv_session_delete_failed');
    }
  }

  private safeAudit(record: RevealAuditRecord): Promise<void> {
    return this.deps.audit.recordReveal(record).catch(() => undefined);
  }

  private async auditFailedReveal(
    record: RevealTokenRecord | null,
    userId: string,
    tokenHash: string,
    reason: string,
    now: Date,
    ctx: RequestContext,
  ): Promise<void> {
    await this.safeAudit({
      tenantId: record?.tenantId ?? 'unknown',
      userId: record?.userId ?? userId,
      mandateId: record?.mandateId ?? null,
      cardId: record?.cardId ?? null,
      event: 'reveal_failed',
      outcome: 'failure',
      reason,
      tokenHashPrefix: tokenHashPrefix(tokenHash),
      requesterIp: ctx.ip ?? null,
      requestId: ctx.requestId ?? null,
      at: now,
    });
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

    const now = this.deps.clock();
    if (expiryInPast(expMonth, expYear, now)) {
      throw Errors.validation('Card has expired');
    }

    const cardId = randomUUID();
    const { vaultRef } = await this.deps.vault.store({
      tenantId,
      classification: 'pan',
      value: pan,
      aad: panAad(tenantId, cardId),
    });

    try {
      const existing = await this.deps.store.listActiveCards(tenantId, userId);
      const shouldDefault = existing.length === 0;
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
        isDefault: false,
        isActive: true,
        createdAt: now,
        updatedAt: now,
      };
      // Insert non-default, then elect via setDefaultCard (clear-then-set) so a concurrent
      // first-card race can't violate the single-default unique index — the loser just isn't default.
      await this.deps.store.insertCard(card);
      if (shouldDefault) {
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
    } catch (err) {
      // Crypto-shred the just-written secret. deactivateCard clears the stored vault_ref (which
      // destroys the envelope DEK); vault.delete removes it from a provider-backed vault.
      await this.deps.store.deactivateCard(tenantId, userId, cardId).catch(() => undefined);
      await this.deps.vault.delete({ tenantId, vaultRef }).catch(() => undefined);
      throw err;
    }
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

/** True if the card's expiry month/year is strictly before the current month. */
function expiryInPast(month: number, year: number, now: Date): boolean {
  const nowYear = now.getUTCFullYear();
  const nowMonth = now.getUTCMonth() + 1;
  return year < nowYear || (year === nowYear && month < nowMonth);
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
