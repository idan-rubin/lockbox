import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import {
  type CreateMandateRequest,
  type CreateMandateResponse,
  LockboxErrorCode,
  type PaymentMethod,
  type RequestRevealTokenResponse,
  type RevealCardDetailsResponse,
  type SubmitCvvResponse,
  type TokenizeRequest,
  type TokenizeResponse,
} from '@lockbox/types';
import type { AuthFailureLimiter } from './audit/auth-failures.js';
import {
  type AuditEvent,
  type AuditRecord,
  type AuditStore,
  recordBestEffort,
  tokenHashPrefix,
} from './audit/store.js';
import { generateRevealToken, hashRevealToken } from './auth/reveal-token.js';
import { detectBrand, formatExpiry, last4, luhnValid, normalizePan, parseExpiry } from './card.js';
import { metadataInput, readCardholderNames, readMetadata } from './card-metadata.js';
import { deleteMetadata } from './metadata-cleanup.js';
import type { Clock } from './clock.js';
import { cvvKey, type CvvSession, type CvvStore } from './cvv/store.js';
import { AppError, Errors } from './errors.js';
import type {
  CardLimits,
  CardRecord,
  CardReservation,
  MandateRecord,
  RevealTokenRecord,
  Store,
} from './store/types.js';
import { cvvAad, panAad } from './vault/aad.js';
import { type StoreInput, UnconfirmedVaultWrite, type VaultProvider } from './vault/provider.js';

/** Caller context captured for the audit trail (never contains cardholder data). */
export interface RequestContext {
  ip?: string | null;
  requestId?: string | null;
  /** Who acted: 'key:<api key id>' or 'session:<session id>'. */
  actor?: string | null;
}

/** What an audit record is about. */
interface AuditSubject {
  tenantId: string;
  userId: string;
  mandateId?: string | null;
  cardId?: string | null;
}

export interface VaultServiceDeps {
  store: Store;
  vault: VaultProvider;
  cvv: CvvStore;
  audit: AuditStore;
  /** The budget of audit rows for reveals whose token names no tenant. */
  authFailures: AuthFailureLimiter;
  clock: Clock;
  cvvTtlMinutes: number;
  revealTokenTtlSeconds: number;
  cardLimits: CardLimits;
  /** Successful reveals one tenant may make in a UTC day. */
  revealDailyCap: number;
  logger?: FastifyBaseLogger;
}

class CvvCleanupFailed extends Error {}

export class VaultService {
  constructor(private readonly deps: VaultServiceDeps) {}

  // --- Mandates ---

  async createMandate(
    tenantId: string,
    userId: string,
    body: CreateMandateRequest,
    ctx: RequestContext = {},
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
    await this.note('mandate_created', { tenantId, userId, mandateId: record.id, cardId }, ctx);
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
    keyId: string,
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
    const now = this.deps.clock();
    await this.checkRevealCap({ tenantId, userId, mandateId }, now, ctx);
    const card = mandate.cardId
      ? await this.deps.store.getCard(tenantId, userId, mandate.cardId)
      : await this.deps.store.getDefaultCard(tenantId, userId);
    if (!card) {
      throw Errors.cardNotFound();
    }
    const session = await this.deps.cvv.get(cvvKey(tenantId, card.id), now);
    if (!session) {
      throw Errors.cvvExpired();
    }

    const { token, tokenHash } = generateRevealToken();
    const createdAt = this.deps.clock();
    const expiresAt = new Date(createdAt.getTime() + this.deps.revealTokenTtlSeconds * 1000);
    const record: RevealTokenRecord = {
      tokenHash,
      keyId,
      tenantId,
      userId,
      mandateId,
      cardId: card.id,
      expiresAt,
      consumedAt: null,
      createdAt,
    };
    const result = await this.deps.store.insertRevealToken(record, this.deps.clock);
    if (result === 'mandate_not_found') throw Errors.mandateNotFound();
    if (result === 'tenant_not_active') {
      throw Errors.forbidden('Tenant is not active', result);
    }
    if (result !== 'inserted') throw Errors.unauthorized('Invalid API key', result);
    await this.note('reveal_token_minted', { tenantId, userId, mandateId, cardId: card.id }, ctx, {
      tokenHashPrefix: tokenHashPrefix(tokenHash),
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
    // The token is the only credential here, so its tenant is checked before anything is
    // read or used up: the token, the mandate and the CVV are still there when the tenant is
    // active again. The answer is the one a token that names nothing gets.
    const presented = await this.deps.store.getRevealToken(tokenHash);
    if (presented && (await this.deps.store.getTenantStatus(presented.tenantId)) !== 'active') {
      await this.auditFailedReveal(presented, tokenHash, 'tenant_not_active', now, ctx);
      throw Errors.revealTokenInvalid();
    }
    // Atomically consume the single-use token so concurrent reveals cannot both succeed.
    const record = presented
      ? await this.deps.store.consumeRevealToken(presented, userId, this.deps.clock)
      : null;
    if (!record) {
      const existing = await this.deps.store.getRevealToken(tokenHash);
      const err =
        !existing || existing.userId !== userId
          ? Errors.revealTokenInvalid()
          : existing.consumedAt
            ? Errors.revealTokenConsumed()
            : Errors.revealTokenExpired();
      await this.auditFailedReveal(existing, tokenHash, err.code, now, ctx);
      throw err;
    }

    // A consumed single-use token is burned even if the steps below fail: the failure is
    // audited and the token is NOT re-armed, preserving single-use.
    let response: RevealCardDetailsResponse;
    let cvvRef: string;
    try {
      // Checked again: the tenant may have reached the cap since the token was minted.
      await this.checkRevealCap(record, now, ctx, record.userId);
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
      const metadata = await readMetadata(this.deps.vault, card);
      const claimed = await this.deps.store.consumeMandate(record.tenantId, record.mandateId, now);
      if (!claimed) {
        throw Errors.mandateAlreadyUsed();
      }
      response = {
        card_number: pan.value,
        card_exp: formatExpiry(card.expMonth, card.expYear),
        card_cvv: cvv.value,
        card_holder: metadata.card_holder,
        email: metadata.email ?? null,
        zip_code: metadata.billing?.zip_code ?? null,
        billing_address: metadata.billing?.line1 ?? null,
        city: metadata.billing?.city ?? null,
        state: metadata.billing?.state ?? null,
      };
      cvvRef = session.vaultRef;
    } catch (err) {
      await this.auditFailedReveal(record, tokenHash, reasonCode(err), now, ctx);
      throw err;
    }

    // From here the card is decrypted. It is handed out only once the CVV is gone and the
    // reveal is on record; if either step fails the caller gets an error and no card.
    if (!(await this.deleteCvv(record.tenantId, record.cardId, cvvRef))) {
      await this.auditFailedReveal(record, tokenHash, 'cvv_delete_failed', now, ctx);
      throw Errors.unavailable();
    }
    try {
      await this.deps.audit.record({
        tenantId: record.tenantId,
        userId: record.userId,
        presentedUserId: record.userId,
        actor: ctx.actor ?? null,
        mandateId: record.mandateId,
        cardId: record.cardId,
        event: 'reveal_succeeded',
        outcome: 'success',
        tokenHashPrefix: tokenHashPrefix(tokenHash),
        requesterIp: ctx.ip ?? null,
        requestId: ctx.requestId ?? null,
        at: now,
      });
    } catch {
      // LoggingAuditStore has logged and counted the failed write.
      throw Errors.unavailable();
    }
    return response;
  }

  /**
   * Refuses once the tenant has made its daily number of successful reveals, counted from the
   * audit trail since 00:00 UTC. Concurrent reveals can pass the check together, so the cap
   * is approximate. Without the count nothing is revealed.
   */
  private async checkRevealCap(
    subject: AuditSubject,
    now: Date,
    ctx: RequestContext,
    presentedUserId?: string,
  ): Promise<void> {
    const { tenantId } = subject;
    const cap = this.deps.revealDailyCap;
    let count: number;
    try {
      count = await this.deps.audit.countSince(tenantId, 'reveal_succeeded', startOfUtcDay(now));
    } catch (err) {
      this.deps.logger?.error({ err, tenantId }, 'reveal_count_unavailable');
      throw Errors.unavailable();
    }
    if (count >= cap) {
      this.deps.logger?.error({ tenantId, count }, 'reveal_cap_reached');
      await recordBestEffort(this.deps.audit, {
        tenantId,
        userId: subject.userId,
        presentedUserId,
        actor: ctx.actor ?? null,
        mandateId: subject.mandateId ?? null,
        cardId: subject.cardId ?? null,
        event: 'reveal_cap_reached',
        outcome: 'failure',
        reason: `count=${count},cap=${cap}`,
        requesterIp: ctx.ip ?? null,
        requestId: ctx.requestId ?? null,
        at: now,
      });
      throw Errors.rateLimited();
    }
    if (count * 5 >= cap * 4) {
      this.deps.logger?.warn({ tenantId, count, cap }, 'reveal_volume_alert');
    }
  }

  /** Removes a revealed card's CVV from the vault and from its session. False if either stays. */
  private async deleteCvv(tenantId: string, cardId: string, vaultRef: string): Promise<boolean> {
    let deleted = true;
    try {
      await this.deps.vault.delete({ tenantId, vaultRef });
    } catch (err) {
      deleted = false;
      this.deps.logger?.warn({ err }, 'cvv_vault_delete_failed');
    }
    try {
      await this.deps.cvv.delete(cvvKey(tenantId, cardId));
    } catch (err) {
      deleted = false;
      this.deps.logger?.warn({ err }, 'cvv_session_delete_failed');
    }
    return deleted;
  }

  /** Records a change that already happened. Losing the row must not undo or fail the change. */
  private note(
    event: AuditEvent,
    subject: AuditSubject,
    ctx: RequestContext,
    extra: Pick<AuditRecord, 'tokenHashPrefix'> = {},
  ): Promise<void> {
    return recordBestEffort(this.deps.audit, {
      tenantId: subject.tenantId,
      userId: subject.userId,
      actor: ctx.actor ?? null,
      mandateId: subject.mandateId ?? null,
      cardId: subject.cardId ?? null,
      event,
      outcome: 'success',
      ...extra,
      requesterIp: ctx.ip ?? null,
      requestId: ctx.requestId ?? null,
      at: this.deps.clock(),
    });
  }

  private auditFailedReveal(
    record: RevealTokenRecord | null,
    tokenHash: string,
    reason: string,
    now: Date,
    ctx: RequestContext,
  ): Promise<void> {
    // Anyone can present a token that names no tenant, so those rows have a budget. A reveal
    // over it is logged and counted instead.
    if (!record && !this.deps.authFailures.allowSharedRow()) {
      this.deps.logger?.warn(
        {
          reason,
          ip: ctx.ip ?? null,
          requestId: ctx.requestId ?? null,
          recorded: false,
          unrecorded: this.deps.authFailures.unrecorded,
        },
        'reveal_failed',
      );
      return Promise.resolve();
    }
    return recordBestEffort(this.deps.audit, {
      tenantId: record?.tenantId ?? null,
      userId: record?.userId ?? null,
      presentedUserId: null,
      actor: ctx.actor ?? null,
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
    ctx: RequestContext = {},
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

    const slot = { id: randomUUID(), tenantId, userId };
    const { id: cardId } = slot;
    const metadata = metadataInput(tenantId, cardId, body);
    const { store } = this.deps;
    if (!(await this.reserveCard(slot))) {
      throw Errors.validation('Card limit reached');
    }

    const brand = detectBrand(pan);
    const digits = last4(pan);
    let vaultRef: string | undefined;
    let metadataRef: string | null = null;
    let cvv: CvvSession | undefined;
    try {
      const saved = await this.storeSecret(cardId, {
        tenantId,
        classification: 'pan',
        value: pan,
        aad: panAad(tenantId, cardId),
      });
      vaultRef = saved.vaultRef;
      if (body.cvv) cvv = await this.storeCvv(tenantId, cardId, body.cvv, now);
      if (metadata) metadataRef = (await this.storeSecret(cardId, metadata)).vaultRef;
      await store.insertCard({
        ...slot,
        vaultRef,
        last4: digits,
        brand,
        expMonth,
        expYear,
        metadataRef,
        isActive: true,
        createdAt: now,
        updatedAt: now,
      });
    } catch (err) {
      if (!(await this.recoverCardSave(slot, err, vaultRef, cvv, metadataRef))) throw err;
    }

    await this.note('card_saved', { tenantId, userId, cardId }, ctx);
    if (cvv) await this.note('cvv_submitted', { tenantId, userId, cardId }, ctx);
    return {
      paymentMethod: {
        id: cardId,
        cardType: brand,
        lastFourDigits: digits,
        expiryDate: formatExpiry(expMonth, expYear),
      },
    };
  }

  private async reserveCard(slot: CardReservation): Promise<boolean> {
    const { store, cardLimits, logger } = this.deps;
    try {
      return await store.reserveCard(slot, cardLimits);
    } catch (err) {
      logger?.error({ tenantId: slot.tenantId, cardId: slot.id }, 'card_reservation_unconfirmed');
      await this.recoverCardSave(slot, err);
      throw err;
    }
  }

  private async storeSecret(cardId: string, input: StoreInput) {
    try {
      return await this.deps.vault.store(input);
    } catch (err) {
      if (err instanceof UnconfirmedVaultWrite) {
        const { tenantId, classification } = input;
        this.deps.logger?.error({ tenantId, cardId, classification }, 'card_storage_unconfirmed');
      }
      throw err;
    }
  }

  /** A lost commit acknowledgement can leave a successfully saved card. */
  private async recoverCardSave(
    slot: CardReservation,
    failure: unknown,
    vaultRef?: string,
    cvv?: CvvSession,
    metadataRef: string | null = null,
  ): Promise<boolean> {
    const { store, logger } = this.deps;
    const { tenantId, userId, id: cardId } = slot;
    try {
      if (vaultRef !== undefined) {
        if (!(await store.hasCardReservation(slot))) {
          return (await store.getCard(tenantId, userId, cardId)) !== null;
        }
        const cvvRemoved = !cvv || (await this.deleteCvv(tenantId, cardId, cvv.vaultRef));
        await this.cleanupFailedSave(tenantId, vaultRef, metadataRef);
        if (!cvvRemoved) throw new CvvCleanupFailed();
      }
      if (failure instanceof UnconfirmedVaultWrite || failure instanceof CvvCleanupFailed) {
        return false;
      }
      await store.releaseCardReservation(slot);
    } catch {
      logger?.error({ tenantId, cardId }, 'card_cleanup_failed');
    }
    return false;
  }

  private async cleanupFailedSave(tenantId: string, vaultRef: string, metadataRef: string | null) {
    const { vault } = this.deps;
    const removals = [vault.delete({ tenantId, vaultRef })];
    if (metadataRef !== null) removals.push(vault.delete({ tenantId, vaultRef: metadataRef }));
    const results = await Promise.allSettled(removals);
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  }

  async submitCvv(
    tenantId: string,
    userId: string,
    cardId: string,
    cvvValue: string,
    ctx: RequestContext = {},
  ): Promise<SubmitCvvResponse> {
    const card = await this.deps.store.getCard(tenantId, userId, cardId);
    if (!card) {
      throw Errors.cardNotFound();
    }
    const { expiresAt } = await this.storeCvv(tenantId, cardId, cvvValue, this.deps.clock());
    await this.note('cvv_submitted', { tenantId, userId, cardId }, ctx);
    return { cvvAvailableUntil: expiresAt.toISOString() };
  }

  async listPaymentMethods(
    tenantId: string,
    userId: string,
    ctx: RequestContext = {},
  ): Promise<PaymentMethod[]> {
    const cards = await this.deps.store.listActiveCards(tenantId, userId);
    const now = this.deps.clock();
    if (!cards.length) return [];
    await this.note('cards_listed', { tenantId, userId }, ctx);
    const [names, sessions] = await Promise.all([
      readCardholderNames(this.deps.vault, cards),
      Promise.all(cards.map((card) => this.deps.cvv.get(cvvKey(tenantId, card.id), now))),
    ]);
    return cards.map((card, index) => {
      const name = names.get(card.id);
      if (name === undefined) {
        this.deps.logger?.warn({ tenantId, cardId: card.id }, 'card_metadata_unavailable');
      }
      return toPaymentMethod(card, name || null, sessions[index]?.expiresAt ?? null);
    });
  }

  async deleteCard(
    tenantId: string,
    userId: string,
    cardId: string,
    ctx: RequestContext = {},
  ): Promise<void> {
    const card = await this.deps.store.getCard(tenantId, userId, cardId);
    if (!card) {
      throw Errors.cardNotFound();
    }
    const key = cvvKey(tenantId, card.id);
    const session = await this.deps.cvv.get(key, this.deps.clock());
    if (session) {
      await this.deps.vault.delete({ tenantId, vaultRef: session.vaultRef });
    }
    await this.deps.cvv.delete(key);
    const { vault, store, logger } = this.deps;
    await vault.delete({ tenantId, vaultRef: card.vaultRef });
    const pending = vault.storesExternally ? card.metadataRef : null;
    await store.deactivateCard(tenantId, userId, cardId, pending);
    if (card.metadataRef !== null) {
      await deleteMetadata(
        store,
        vault,
        { tenantId, id: cardId, metadataRef: card.metadataRef },
        logger,
      );
    }
    await this.note('card_deleted', { tenantId, userId, cardId }, ctx);
  }

  async setDefaultCard(
    tenantId: string,
    userId: string,
    cardId: string,
    ctx: RequestContext = {},
  ): Promise<void> {
    if (!(await this.deps.store.setDefaultCard(tenantId, userId, cardId))) {
      throw Errors.cardNotFound();
    }
    await this.note('card_default_set', { tenantId, userId, cardId }, ctx);
  }

  private async storeCvv(
    tenantId: string,
    cardId: string,
    cvvValue: string,
    now: Date,
  ): Promise<CvvSession> {
    const key = cvvKey(tenantId, cardId);
    const ttlSeconds = this.deps.cvvTtlMinutes * 60;
    const previous = await this.deps.cvv.get(key, now);
    if (previous) {
      await this.deps.vault.delete({ tenantId, vaultRef: previous.vaultRef });
    }
    const { vaultRef } = await this.storeSecret(cardId, {
      tenantId,
      classification: 'cvv',
      value: cvvValue,
      aad: cvvAad(tenantId, cardId),
      ttlSeconds,
    });
    try {
      const expiresAt = await this.deps.cvv.put(key, vaultRef, ttlSeconds, now);
      return { vaultRef, expiresAt };
    } catch (err) {
      if (!(await this.deleteCvv(tenantId, cardId, vaultRef))) {
        this.deps.logger?.error({ tenantId, cardId }, 'card_cleanup_failed');
        throw new CvvCleanupFailed('CVV cleanup failed', { cause: err });
      }
      throw err;
    }
  }
}

/** The reason an audit row gives for a failure: a stable code, never an error's message. */
function reasonCode(err: unknown): string {
  return err instanceof AppError ? err.code : LockboxErrorCode.Internal;
}

function startOfUtcDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** True if the card's expiry month/year is strictly before the current month. */
function expiryInPast(month: number, year: number, now: Date): boolean {
  const nowYear = now.getUTCFullYear();
  const nowMonth = now.getUTCMonth() + 1;
  return year < nowYear || (year === nowYear && month < nowMonth);
}

function toPaymentMethod(
  card: CardRecord,
  holder: string | null,
  cvvExpiresAt: Date | null,
): PaymentMethod {
  return {
    id: card.id,
    lastFourDigits: card.last4,
    cardType: card.brand,
    cardHolderName: holder,
    expiryDate: formatExpiry(card.expMonth, card.expYear),
    isDefault: card.isDefault,
    isCvvValid: cvvExpiresAt !== null,
    cvvAvailableUntil: cvvExpiresAt ? cvvExpiresAt.toISOString() : null,
  };
}
