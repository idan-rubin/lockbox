import type {
  CreateMandateResponse,
  RequestRevealTokenResponse,
  TokenizeResponse,
} from '@lockbox/types';
import { describe, expect, it, vi } from 'vitest';
import { InMemoryAuditStore } from './audit/store.js';
import { readMetadata } from './card-metadata.js';
import {
  buildTestApp,
  createMandate,
  requestRevealToken,
  reveal,
  skHeaders,
  TENANT_ID,
  tokenize,
  USER_ID,
} from './test-helpers.js';
import { metadataAad, panAad } from './vault/aad.js';
import { UnconfirmedVaultWrite } from './vault/provider.js';

const billing = {
  line1: '123 Main Street',
  city: 'Montréal',
  state: 'Québec',
  zip_code: 'H2X 1Y4',
  country: 'Canada',
};
const contact = { card_holder: 'Éva Martin', email: 'eva@example.com', billing };

describe('card metadata', () => {
  it.each(['card_holder', 'email', ...Object.keys(billing)])(
    'rejects duplicate card data in %s before reserving capacity or writing secrets',
    async (field) => {
      const audit = new InMemoryAuditStore();
      const { app, store, vault } = await buildTestApp(undefined, audit);
      const reserve = vi.spyOn(store, 'reserveCard');
      const save = vi.spyOn(vault, 'store');
      const log = vi.spyOn(app.log, 'error');
      for (const value of [
        '4242424242424242',
        '4242 4242-4242 4242',
        'other 5555-5555-5555-4444',
        '123',
        ' １-２-３ ',
        'CVC: 456',
        'CVV is 123',
        'CSC 123',
        '123 CVV',
        'CID: 456',
        'security code 456',
      ]) {
        const input = field in billing ? { billing: { [field]: value } } : { [field]: value };
        const response = await tokenize(app, input);
        expect(response.statusCode).toBe(400);
        expect(response.body).not.toContain(value);
        expect(JSON.stringify([audit.events, log.mock.calls])).not.toContain(value);
      }
      expect(reserve).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      await app.close();
    },
  );

  it('preserves names, addresses, numeric country codes and contact numbers', async () => {
    const { app, store, vault } = await buildTestApp();
    for (const email of [
      'placid2020@example.com',
      '919876543210@example.com',
      '4242424242424241@example.com',
    ]) {
      const details = {
        card_holder: 'Jane Placid',
        email,
        billing: { line1: 'Avenida del Cid 123', city: 'Lake Placid 12946', country: '840' },
      };
      const response = await tokenize(app, details);
      expect(response.statusCode).toBe(200);
      const {
        paymentMethod: { id },
      } = response.json<TokenizeResponse>();
      const card = await store.getCard(TENANT_ID, USER_ID, id);
      if (!card) throw new Error('Missing saved card');
      expect(await readMetadata(vault, card)).toEqual(details);
    }
    await app.close();
  });

  it('stores only ciphertext, opens just metadata for listing and returns contact details on reveal', async () => {
    const audit = new InMemoryAuditStore();
    const { app, store, vault } = await buildTestApp(undefined, audit);
    const insert = vi.spyOn(store, 'insertCard');
    const {
      paymentMethod: { id },
    } = (await tokenize(app, contact)).json<TokenizeResponse>();
    const card = await store.getCard(TENANT_ID, USER_ID, id);
    if (!card?.metadataRef) throw new Error('Missing sealed metadata');
    expect(card.metadataRef).not.toBe(card.vaultRef);
    const open = vi.spyOn(vault, 'reveal');
    const listed = await app.inject({
      method: 'GET',
      url: '/api/iframe/cards',
      headers: skHeaders,
    });
    expect(listed.json()).toMatchObject([{ cardHolderName: contact.card_holder }]);
    expect(listed.body).not.toContain(contact.email);
    expect(open).toHaveBeenCalledExactlyOnceWith({
      tenantId: TENANT_ID,
      vaultRef: card.metadataRef,
      aad: metadataAad(TENANT_ID, id),
    });
    expect(audit.events).toContainEqual(
      expect.objectContaining({ event: 'cards_listed', userId: USER_ID }),
    );
    expect(await readMetadata(vault, card)).toEqual(contact);

    const { mandate_id } = (await createMandate(app)).json<CreateMandateResponse>();
    const { reveal_token } = (
      await requestRevealToken(app, mandate_id)
    ).json<RequestRevealTokenResponse>();
    const result = await reveal(app, reveal_token);
    expect(result.json()).toMatchObject({
      card_holder: contact.card_holder,
      email: contact.email,
      billing_address: billing.line1,
      zip_code: billing.zip_code,
      city: billing.city,
      state: billing.state,
    });
    const persisted = JSON.stringify([card, insert.mock.calls, audit.events]);
    for (const value of [
      contact.card_holder,
      contact.email,
      ...Object.values(billing),
      '4242424242424242',
    ]) {
      expect(persisted).not.toContain(value);
    }
    const remove = vi.spyOn(vault, 'delete');
    const deletion = await app.inject({
      method: 'DELETE',
      url: `/api/iframe/cards/${id}`,
      headers: skHeaders,
    });
    expect(deletion.statusCode).toBeLessThan(300);
    for (const vaultRef of [card.metadataRef, card.vaultRef]) {
      expect(remove).toHaveBeenCalledWith({ tenantId: TENANT_ID, vaultRef });
    }
    await app.close();
  });

  it('distinguishes a short postal code from an exact CVV copy', async () => {
    const { app } = await buildTestApp();
    const billing = { zip_code: '3000' };
    expect((await tokenize(app, { cvv: '3000', billing })).statusCode).toBe(400);
    expect((await tokenize(app, { cvv: undefined, card_holder: '123' })).statusCode).toBe(400);
    expect((await tokenize(app, { cvv: '123', billing })).statusCode).toBe(200);
    await app.close();
  });

  it('lists other cards and lets the user delete a card with unreadable metadata', async () => {
    const { app, vault, store } = await buildTestApp();
    const {
      paymentMethod: { id },
    } = (await tokenize(app, contact)).json<TokenizeResponse>();
    const { paymentMethod: other } = (await tokenize(app)).json<TokenizeResponse>();
    const broken = await store.getCard(TENANT_ID, USER_ID, id);
    const open = vault.reveal.bind(vault);
    vi.spyOn(vault, 'reveal').mockImplementation((input) =>
      input.vaultRef === broken?.metadataRef
        ? Promise.resolve({ value: contact.email })
        : open(input),
    );
    const log = vi.spyOn(app.log, 'warn');
    const listed = await app.inject({
      method: 'GET',
      url: '/api/iframe/cards',
      headers: skHeaders,
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id, cardHolderName: null }),
        expect.objectContaining({ id: other.id, cardHolderName: 'Jane Doe' }),
      ]),
    );
    expect(log).toHaveBeenCalledWith(
      { tenantId: TENANT_ID, cardId: id },
      'card_metadata_unavailable',
    );
    expect(JSON.stringify([listed.body, log.mock.calls])).not.toContain(contact.email);
    const deletion = await app.inject({
      method: 'DELETE',
      url: `/api/iframe/cards/${id}`,
      headers: skHeaders,
    });
    expect(deletion.statusCode).toBeLessThan(300);
    await app.close();
  });

  it('keeps the name available if the card number cannot be removed', async () => {
    const { app, vault, store, service } = await buildTestApp();
    const {
      paymentMethod: { id },
    } = (await tokenize(app, { ...contact, cvv: undefined })).json<TokenizeResponse>();
    const card = await store.getCard(TENANT_ID, USER_ID, id);
    const remove = vi
      .spyOn(vault, 'delete')
      .mockRejectedValueOnce(new Error('provider unavailable'));
    await expect(service.deleteCard(TENANT_ID, USER_ID, id)).rejects.toThrow(
      'provider unavailable',
    );
    expect(remove).toHaveBeenCalledExactlyOnceWith({
      tenantId: TENANT_ID,
      vaultRef: card?.vaultRef,
    });
    expect(await service.listPaymentMethods(TENANT_ID, USER_ID)).toMatchObject([
      { id, cardHolderName: contact.card_holder },
    ]);
    await service.deleteCard(TENANT_ID, USER_ID, id);
    expect(await service.listPaymentMethods(TENANT_ID, USER_ID)).toEqual([]);
    await app.close();
  });

  it('still refuses checkout when metadata is unreadable', async () => {
    const { app, vault } = await buildTestApp();
    await tokenize(app, contact);
    const { mandate_id } = (await createMandate(app)).json<CreateMandateResponse>();
    const { reveal_token } = (
      await requestRevealToken(app, mandate_id)
    ).json<RequestRevealTokenResponse>();
    const open = vault.reveal.bind(vault);
    vi.spyOn(vault, 'reveal').mockImplementation((input) =>
      input.aad?.endsWith(':metadata') ? Promise.resolve({ value: contact.email }) : open(input),
    );
    const response = await reveal(app, reveal_token);
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain(contact.email);
    await app.close();
  });

  it('sends only metadata to the external vault under its own classification', async () => {
    const { app, store } = await buildTestApp(undefined, undefined, {
      env: {
        LOCKBOX_VAULT_PROVIDER: 'provider-backed',
        LOCKBOX_VAULT_URL: 'https://vault.example',
        LOCKBOX_VAULT_TOKEN: 'test',
      },
    });
    const send = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ id: 'pan-ref' }))
      .mockResolvedValueOnce(Response.json({ id: 'cvv-ref' }))
      .mockResolvedValueOnce(Response.json({ id: 'metadata-ref' }));
    try {
      const {
        paymentMethod: { id },
      } = (await tokenize(app, contact)).json<TokenizeResponse>();
      const body = send.mock.calls[2]?.[1]?.body;
      if (typeof body !== 'string') throw new Error('Missing vault request');
      const { value, ...request } = JSON.parse(body) as { value: string };
      expect(request).toEqual({
        tenant_id: TENANT_ID,
        classification: 'metadata',
        aad: metadataAad(TENANT_ID, id),
      });
      expect(JSON.parse(value)).toEqual(contact);
      expect(await store.getCard(TENANT_ID, USER_ID, id)).toMatchObject({
        vaultRef: 'pan-ref',
        metadataRef: 'metadata-ref',
      });
    } finally {
      send.mockRestore();
      await app.close();
    }
  });

  it('binds metadata to the tenant, card and purpose', async () => {
    const { app, store, vault } = await buildTestApp();
    await tokenize(app);
    const [card] = await store.listActiveCards(TENANT_ID, USER_ID);
    if (!card?.metadataRef) throw new Error('Missing sealed metadata');
    for (const aad of [
      metadataAad('another-tenant', card.id),
      metadataAad(TENANT_ID, 'another-card'),
      panAad(TENANT_ID, card.id),
    ]) {
      await expect(
        vault.reveal({ tenantId: TENANT_ID, vaultRef: card.metadataRef, aad }),
      ).rejects.toThrow();
    }
    await app.close();
  });

  it('cleans up known secrets and retains the slot on an unconfirmed metadata write', async () => {
    const { app, store, vault } = await buildTestApp();
    const save = vault.store.bind(vault);
    vi.spyOn(vault, 'store').mockImplementation(async (input) => {
      if (input.classification === 'metadata') throw new UnconfirmedVaultWrite('unknown outcome');
      return save(input);
    });
    const remove = vi.spyOn(vault, 'delete');
    const log = vi.spyOn(app.log, 'error');
    expect((await tokenize(app, contact)).statusCode).toBe(500);
    const [held] = await store.listCardReservations(TENANT_ID);
    expect(held).toBeDefined();
    expect(remove).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith(
      { tenantId: TENANT_ID, cardId: held?.id, classification: 'metadata' },
      'card_storage_unconfirmed',
    );
    expect(JSON.stringify(log.mock.calls)).not.toContain(contact.email);
    await app.close();
  });
});
