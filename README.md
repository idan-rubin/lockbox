# ![Lockbox](.github/assets/lockbox.svg)

<p align="center">
  <a href="#quickstart">Try it</a> ·
  <a href="#integration">Integrate</a> ·
  <a href="API.md">API</a> ·
  <a href="#deployment">Deploy</a> ·
  <a href="#security">Security</a>
</p>

**Lockbox is an open-source, self-hosted card vault for agentic payments.** Your agent
can refer to a saved card by ID without seeing the card number. Your backend decides
when to retrieve the details and send them to your payment processor.

You host the card form and the vault, choose where the data lives, and get an audit
trail of each reveal.

<p align="center">
  We review changes with
  <a href="https://github.com/anthropics/claude-plugins-official/tree/main/plugins/security-guidance"><img src="https://cdn.jsdelivr.net/npm/@lobehub/icons-static-png@2.13.0/light/claude-color.png" width="18" height="18" align="absmiddle" alt="" />&nbsp;<b>Claude&nbsp;Code</b></a>
  and monitor commits with
  <a href="https://help.openai.com/en/articles/20001107-codex-security"><picture><source media="(prefers-color-scheme: dark)" srcset="https://cdn.jsdelivr.net/npm/@lobehub/icons-static-png@2.13.0/dark/openai.png" /><img src="https://cdn.jsdelivr.net/npm/@lobehub/icons-static-png@2.13.0/light/openai.png" width="18" height="18" align="absmiddle" alt="" /></picture>&nbsp;<b>OpenAI&nbsp;Daybreak</b></a>.<br />
  <sub>Daybreak reported no findings for the <a href="https://github.com/idan-rubin/lockbox/commit/5f50e1bf5512f26fb6c753922a2ea850645ab052">v0.2.0&nbsp;commit</a>.</sub>
</p>

## Quickstart

Save and retrieve a test card in Chromium with [Node.js 24](.node-version)
(at least 24.11.0) and [pnpm 10.29.3](package.json). Leave `DATABASE_URL` and
`REDIS_URL` unset to use in-memory stores. This test runs without Docker or a
payment processor.

```sh
git clone https://github.com/idan-rubin/lockbox.git
cd lockbox
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @lockbox/e2e exec playwright install chromium
pnpm e2e
```

Expect **`1 passed`**. The [browser test](e2e/tests/round-trip.spec.ts) starts a checkout,
hosted fields, and the vault on ports `3390`, `5390`, and `8390`. It saves a test card
ending in `4242`, verifies a server-side reveal, then shuts down all three services.

<details>
<summary><strong>Run the services locally with Docker Compose</strong></summary>

Follow the [local setup guide](infra/k8s/README.md#local-stack) to generate development
secrets and start the API, hosted fields, PostgreSQL, and Redis. Keep the same `.env`
while using that database. Check `http://localhost:8080/readyz` for `{"status":"ok"}`.

Compose starts without a tenant. In a second terminal, issue a test key for your backend.

```sh
docker compose exec vault-api node dist/admin.js issue-key \
  --tenant 00000000-0000-4000-8000-000000000001 --mode test
```

The command prints the key once. Keep it on your development server. Run your checkout
at `http://localhost:3000` with the form at `http://localhost:5173` and the API at
`http://localhost:8080`.
Use this stack only for local development with test cards.

</details>

## How a payment works

1. **Start a session.** Your backend authenticates the customer and requests a short-lived
   session for that user. The React wallet SDK uses it to load the card form.
2. **Save a card.** The [hosted fields](apps/hosted-fields) run in an iframe on a separate
   origin and send card details directly to the [vault API](apps/vault-api). The checkout
   receives a [card ID, brand, last four digits, and expiry](packages/types/src/iframe.ts).
3. **Create a mandate.** After confirming the customer's approval, your backend records
   the purchase details. Include `card_id` to select a saved card. Otherwise Lockbox
   uses the customer's default card. Use `CvvCollector` if the verification code (CVV)
   is missing or expired.
4. **Reveal once.** Your backend requests a single-use token bound to the issuing key,
   tenant, customer, card, and mandate. When the backend redeems the token, Lockbox
   deletes the CVV and records the reveal before returning the card details. Your
   backend submits the payment to your processor.

Keep the card number, CVV, and reveal token out of agent prompts, tool results, and logs.

## Integration

Upgrading from 0.1.x? Lockbox 0.2.0 moves all six public endpoints from `/api/v2` to
`/api/v1`. Update your backend and wallet SDK together with the vault. The old paths
return 404. Request bodies, response fields and `/api/iframe` routes stay the same.
**The 0.1.0 PostgreSQL schema cannot be upgraded in place.** Follow the
[upgrade steps](infra/k8s/README.md#switch-to-the-v1-api) before deploying.

### Connect your backend

The [HTTP API reference](API.md) covers all six public endpoints and five hosted-fields
routes. Give each tenant a [server-side secret key](infra/k8s/README.md#commands-in-the-vault-pod).

| Action                  | Endpoint                                        | Authentication    |
| ----------------------- | ----------------------------------------------- | ----------------- |
| Start a browser session | `POST /api/v1/session`                          | Server            |
| List saved cards        | `GET /api/v1/wallet/payment-methods`            | Server or session |
| Create a mandate        | `POST /api/v1/mandate/create`                   | Server            |
| Request a reveal token  | `POST /api/v1/wallet/request_card_reveal_token` | Server            |
| Redeem the token        | `GET /api/v1/wallet/reveal_card_details`        | Reveal token      |
| End a session           | `POST /api/v1/session/revoke`                   | Session           |

For server calls, send the tenant key in `x-api-key` and the authenticated customer's ID
in `x-user-id`. For session calls, send the client token in `x-lockbox-session`. To redeem
a reveal token, send `Authorization: Bearer <token>` and the same `x-user-id`.
See the [checkout example](e2e/tests/round-trip.spec.ts).

### Embed the React form

The [wallet SDK](packages/wallet) builds from source with the repository. Installing
`@idan-rubin/lockbox-wallet` separately requires access to [GitHub Packages](https://github.com/users/idan-rubin/packages/npm/package/lockbox-wallet).

Choose a stable, opaque user ID for each customer. Keep personal details, payment data,
and credentials out of the ID.

Implement `POST /checkout/session` in your application. Derive the user ID from the
signed-in customer, call the vault's `POST /api/v1/session` on the server, and return
`{"client_token":"…"}` to the browser. Replace the example origins with your own.

```tsx
import { CollectForm, LockboxProvider } from '@idan-rubin/lockbox-wallet';
import '@idan-rubin/lockbox-wallet/dist/index.css';

async function getClientToken(): Promise<string> {
  const response = await fetch('/checkout/session', { method: 'POST' });
  if (!response.ok) throw new Error('Could not start a card session');
  const { client_token } = await response.json();
  return client_token;
}

export function SaveCard({ userId }: { userId: string }) {
  return (
    <LockboxProvider
      userId={userId}
      getClientToken={getClientToken}
      fieldsUrl="https://fields.example.com"
      apiUrl="https://vault.example.com"
    >
      <CollectForm />
    </LockboxProvider>
  );
}
```

Show the customer which account will receive the card. The `onSuccess` callback on
`CollectForm` receives the saved payment method. Use [`useLockbox().payments`](packages/wallet/src/provider.tsx)
to list cards, select a default, or remove a card.

## Deployment

Run the vault API and hosted fields from a matching pair of [release images](https://github.com/idan-rubin/lockbox/releases)
or [build them locally](infra/k8s/README.md#images). Configure the vault URL and allowed
checkout origins when the hosted fields container starts. The same image can serve
different environments.

- **New installation** — Follow the [Kubernetes guide](infra/k8s/README.md#production-deploys).
  The production deployment uses TLS for PostgreSQL and Redis, and Vault Transit for
  envelope encryption. Configure trusted proxies, network policies, and dedicated HTTPS
  origins before rollout.
- **Database setup** — Start with an empty PostgreSQL database. The vault creates its
  schema on first start. Version 0.1.0 and earlier schemas have no in-place upgrade path.
  Preserve any data you need before switching databases.
- **Operations** — Review [key rotation](infra/k8s/README.md#commands-in-the-vault-pod),
  [retention](SECURITY.md#data-retention--purge-pci-dss-req-3), and
  [monitoring](SECURITY.md#monitoring--incident-response-pci-dss-req-10-11).

## Security

We use [Claude Code’s Security Guidance plugin](https://github.com/anthropics/claude-plugins-official/tree/main/plugins/security-guidance)
to review changes during development. [OpenAI Daybreak Defense Factory](https://help.openai.com/en/articles/20001107-codex-security)
automatically scans new commits to `main`.

> [!IMPORTANT]
> A tenant secret key can access that tenant's stored cards. Your backend must verify
> customer approval independently. Keep tenant keys and reveal tokens off the client.
> The browser example in the test harness uses a test-only key.

Read the [trust model](SECURITY.md#trust-model) and [host page requirements](SECURITY.md#host-pages-that-embed-the-card-form)
before integrating. Use only synthetic card data in development, tests, and issue reports.
[Report a vulnerability privately](SECURITY.md#reporting-a-security-issue).

Lockbox uses envelope encryption for card numbers by default. With an external vault
provider, the card record holds a reference to the provider's copy. Review the
[storage and key management options](SECURITY.md#key-management-lifecycle-pci-dss-req-3).

**PCI DSS scope depends on your deployment.** Include the hosted fields, vault API,
vault provider, and any backend that handles revealed card details in your
[PCI DSS assessment](https://www.pcisecuritystandards.org/standards/pci-dss/).
Merchants must delete the CVV across all systems when authorization completes, even if
it is encrypted. The 60-minute maximum lifetime of a CVV reference does not extend
that deadline. See [CVV handling](SECURITY.md#cvv-handling) and the
[PCI Security Standards Council guidance](https://www.pcisecuritystandards.org/faqs/1319/).

## Contributing

[Open an issue](https://github.com/idan-rubin/lockbox/issues) for a bug or feature request.
For a code change, include a test that demonstrates the behavior and run the
[CI checks](.github/workflows/ci.yml) locally.

```sh
pnpm audit --prod --audit-level high
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

Run `pnpm e2e` for checkout changes. Lockbox is available under the [MIT License](LICENSE).

[![CI](https://github.com/idan-rubin/lockbox/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/idan-rubin/lockbox/actions/workflows/ci.yml)
