import { expect, test } from '@playwright/test';

const API = 'http://localhost:8390';
const SK = 'sk_e2e';
const USER = 'e2e-user';

test('captures a card via the isolated iframe, then reveals it server-side', async ({
  page,
  request,
}) => {
  // 1. Capture: type the card into the cross-origin hosted-fields iframe.
  const wallet = page.waitForResponse(
    (res) =>
      res.url() === `${API}/api/v1/wallet/payment-methods` && res.request().method() === 'GET',
  );
  await page.goto('/');
  expect((await wallet).ok()).toBeTruthy();
  const frame = page.frameLocator('iframe[title="Secure card fields"]');
  await frame.getByLabel('Card number').fill('4242424242424242');
  await frame.getByLabel('Expiry').fill('12/30');
  await frame.getByLabel('Security code').fill('123');
  await frame.getByLabel('Name on card').fill('Jane Doe');

  // The iframe must auto-size to its content (it is mounted with no fixed height), so every
  // field is visible instead of clipped at the browser-default ~150px.
  const iframeBox = await page.locator('iframe[title="Secure card fields"]').boundingBox();
  expect(iframeBox?.height ?? 0).toBeGreaterThan(250);

  // The host can never read the iframe inputs; it only sees the tokenized result.
  await page.getByRole('button', { name: /save card/i }).click();
  await expect(page.getByTestId('result')).toHaveText('saved:4242');

  // 2. Reveal: server-side mandate -> reveal token -> full card details.
  const mandate = await request.post(`${API}/api/v1/mandate/create`, {
    headers: { 'x-api-key': SK, 'x-user-id': USER },
    data: {
      product: 'Donation',
      price: 50,
      currency: 'USD',
      merchant: 'example.org',
      merchant_link: 'https://example.org',
      product_description: 'e2e',
      mode: 'test',
    },
  });
  expect(mandate.ok()).toBeTruthy();
  const mandateId = ((await mandate.json()) as { mandate_id: string }).mandate_id;

  const tokenRes = await request.post(`${API}/api/v1/wallet/request_card_reveal_token`, {
    headers: { 'x-api-key': SK, 'x-user-id': USER },
    data: { mandate_id: mandateId },
  });
  expect(tokenRes.ok()).toBeTruthy();
  const revealToken = ((await tokenRes.json()) as { reveal_token: string }).reveal_token;

  const reveal = await request.get(`${API}/api/v1/wallet/reveal_card_details`, {
    headers: { authorization: `Bearer ${revealToken}`, 'x-user-id': USER },
  });
  expect(reveal.ok()).toBeTruthy();
  const card = (await reveal.json()) as { card_number: string; card_cvv: string; card_exp: string };
  expect(card.card_number).toBe('4242424242424242');
  expect(card.card_cvv).toBe('123');
  expect(card.card_exp).toBe('12/30');
});
