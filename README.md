# Lockbox

> First-party card vault for agentic payment flows.

Lockbox is an in-house, PCI-minded card vault. It captures card data in isolated
hosted fields (so card data never touches a host application's JS/DOM), stores the
PAN in a **pluggable, provider-agnostic compliant cloud vault service**, holds the
CVV transiently for a strict 60-minute window, and exposes an **audited, single-use
card-reveal** so an authorized backend can complete a payment.

It is a drop-in replacement for the third-party vault both consuming products
previously depended on: same wire protocol, same SDK surface — re-homed in-house.

## Why

The previous third-party vault is discontinuing support for agentic browser
navigation — the exact reveal-card-to-agent model our products are built on.
Lockbox brings that capability fully in-house, on our terms, just as safely.

## Architecture

```
packages/
  types/        @lockbox/types  — zod contracts (API, iframe protocol, SDK props, errors)
  wallet-core/  framework-agnostic SDK core (REST client, iframe controller, postMessage)
  wallet/       @idan-rubin/lockbox-wallet — React SDK (LockboxProvider, CollectForm, CvvCollector, useLockbox)
apps/
  vault-api/    Fastify service — public v2 API + iframe API, pluggable vault provider
  hosted-fields/ Vite app served from the ISOLATED origin (card data entry)
```

Consumed over HTTP by services in any language; the SDK is shared by any web frontend.

## Security model (summary)

- **Hosted-field isolation** — sensitive inputs live in an iframe on a dedicated
  origin; the host page cannot read them (same-origin policy).
- **Three credentials, three scopes** — browser-exposable public key (tokenize/manage,
  never reveal), server secret key (mandate + reveal-token), single-use reveal bearer.
- **Transient CVV** — stored only for a hard 60-minute window; never persisted beyond it.
- **Audited reveal** — every PAN reveal is single-use, short-lived, bound, and logged.
- **No plaintext at rest** — PANs live in the vault provider; our DB keeps only
  references + non-sensitive metadata (last4/brand/expiry).

See [SECURITY.md](./SECURITY.md). **Never** put real card numbers in code, tests, or logs.

## Development

Requires Node (see `.node-version`) and pnpm 10.

```bash
pnpm install
pnpm build
pnpm lint
pnpm typecheck
pnpm test
```

## License

[MIT](./LICENSE)
