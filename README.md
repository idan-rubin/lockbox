# Lockbox

**Protect card details from capture to checkout.**

Lockbox is an open-source, self-hosted card vault for agentic payments. A customer enters
their card in an iframe served from a dedicated origin. Your checkout receives a card
reference and display details such as the last four digits. When a payment needs the full
card number, your backend can request a single-use reveal token for that transaction.

## Why Lockbox

We want everyone to have access to the best credit card vault we can build. By developing
Lockbox in the open, we give teams anywhere the ability to inspect how card data is handled,
choose where it lives, and decide who can access it for a payment.

## How a payment works

1. **Capture.** Your backend creates a short-lived session for the customer. The React SDK
   embeds the hosted fields, which send the card data directly to the vault API.
2. **Store.** The vault protects the card number using envelope encryption or a configured
   vault provider. Postgres holds the card reference and display metadata. The card
   verification code (CVV) has a separate, time-limited reference.
3. **Reveal.** Your backend creates a payment mandate and exchanges it for a token bound
   to the tenant, customer, card, and mandate. The vault accepts the token once and emits
   audit events for reveal attempts. The backend that receives the card details can then
   submit the payment to its processor.

## Run the example

From a clone of this repository, use Node.js 24 and pnpm 10.29.3. The browser test starts
a local checkout, hosted fields, and an in-memory vault. It saves a test card through the
iframe and exercises the server-side reveal. Use test cards only.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @lockbox/e2e exec playwright install chromium
pnpm e2e
```

Run `pnpm test` for the unit and contract tests. The [browser test](e2e/tests/round-trip.spec.ts)
shows the requests for the full flow.

## Integrate Lockbox

| Component                           | Use it for                                                                                                                                                                                                                                                              |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [React wallet SDK](packages/wallet) | Embed card capture and CVV collection in a React checkout. The SDK builds from this repository. Its packaged distribution, `@idan-rubin/lockbox-wallet`, requires access to [GitHub Packages](https://github.com/users/idan-rubin/packages/npm/package/lockbox-wallet). |
| [Hosted fields](apps/hosted-fields) | Serve the iframe from its own HTTPS origin and allowlist the applications that may embed it.                                                                                                                                                                            |
| [Vault API](apps/vault-api)         | Create browser sessions, manage saved cards, and authorize reveals from a backend in any language over HTTP.                                                                                                                                                            |
| [Shared contracts](packages/types)  | Use the request, response, and iframe message schemas when building an integration.                                                                                                                                                                                     |

## PCI DSS and deployment

The vault API, hosted fields, vault provider, and any backend that receives full card
details are part of the payment flow you need to assess. Your deployment determines PCI
DSS scope and compliance. Review network segmentation, key custody, access control, audit
retention, and the systems that can affect the checkout. See the [deployment guide](infra/k8s/README.md)
and the [PCI DSS standard](https://www.pcisecuritystandards.org/standards/pci-dss/).

For merchants, PCI DSS prohibits retaining the CVV after authorization, even in encrypted
form. Lockbox caps the CVV reference lifetime at 60 minutes and attempts cleanup on
successful reveal. Your integration must ensure deletion by authorization completion
across the provider, backend, and any other system that handles the code.
[PCI SSC guidance on verification codes](https://www.pcisecuritystandards.org/faqs/1319/)

The [security policy](SECURITY.md) describes the controls and how to report a vulnerability
privately. Lockbox is available under the [MIT License](LICENSE).
