# Security Policy

Lockbox handles cardholder data. Treat every change as security-sensitive.

Below, **[code]** marks controls enforced in this repository and **[operational]** marks
controls that are policy/process and must be enforced by the deployment environment.
Operators are responsible for assessing their deployment against PCI DSS.

## Reporting a vulnerability

Send the affected version, expected behavior, and a reproduction using synthetic
data through GitHub's [private vulnerability reporting form](https://github.com/idan-rubin/lockbox/security/advisories/new).

## Hard rules

- **No real card data anywhere.** Source, tests, fixtures, logs, screenshots, and CI
  must only ever contain network test card numbers (e.g. `4242 4242 4242 4242`).
- **Never log** PAN, CVV, reveal tokens, or secret keys. Logging is redaction-enforced.
- **Protect PANs at rest.** The envelope provider stores encrypted PANs with wrapped
  data keys. With an external vault, the card record stores the provider's reference.
- **CVV is transient.** Use the shortest window needed for authorization. See the
  [CVV handling requirements](#cvv-handling) below.
- **Reveal is privileged** — single-use, short-lived, bound to (tenant, user, mandate,
  card), and audited. Only the server secret key can mint a reveal token; the public
  key can never reveal.
- **Isolated hosted fields** — card inputs render only on the dedicated fields origin;
  host applications must never receive or proxy raw card data.

## Audit logging & retention (PCI-DSS Req 10)

- **[code]** The vault service emits structured events when it mints a reveal token and
  when a reveal succeeds or fails. With PostgreSQL configured, it also attempts to insert
  each event into `reveal_events`. Audit writes are best effort. A storage failure can
  leave a gap in the table while the reveal request completes. Events contain identifiers,
  the outcome, and a short token-hash prefix. They exclude PANs, CVVs, and raw reveal tokens.
- **[operational]** The persistence sink must provide **integrity protection**
  (hash-chaining, WORM storage, or signed forwarding to an append-only SIEM) so the
  trail is tamper-evident. Retain audit records for **at least 12 months**, with the
  most recent **90 days immediately available** for investigation. Forward audit events
  to a centralized SIEM with alerting (see Monitoring & incident response).

## Admin & API-key management (PCI-DSS Req 7, 8)

- **[operational]** Tenant onboarding and API-key issuance, **rotation**, and
  **revocation** must go through an authenticated, **MFA-enforced** admin path operated
  on a **separate network segment** from the public API. Access is least-privilege and
  role-based.
- **[code/dev-only]** The `LOCKBOX_SEED_*` env bootstrap that seeds a tenant + key pair
  exists for local development and e2e only. It **must never** be enabled in production;
  production keys are issued exclusively via the admin path above.

## Key management lifecycle (PCI-DSS Req 3)

- **[operational]** The key-encryption key (KEK) is held in an **HSM or Vault transit
  engine and is non-exportable** — it never leaves the boundary. In production set
  `LOCKBOX_KMS=transit` (`local` is dev-only).
- **[code]** The envelope provider encrypts each value with a fresh data key and stores
  the ciphertext together with the KMS-wrapped data key.
- **[code]** A vault can hold one previous local key beside its KMS
  (`LOCKBOX_KMS_PREVIOUS_KEY_ID`, `LOCKBOX_KMS_PREVIOUS_SECRET`). It only decrypts.
- **[code]** Before the vault listens, it wraps and unwraps a throwaway data key with its
  current key, reads the key id of every stored card, and for each key it holds unwraps the
  data key of up to three cards that key wrapped. It refuses to start if the round trip
  fails, if any card names a key it does not hold, or if a key it holds unwraps none of the
  cards tried for it.
- **[code]** `node dist/admin.js verify-keys` counts the stored cards by the key that wrapped
  them and decrypts each one whose key the vault holds. `rewrap-keys` moves cards from the
  previous key to the current one. `scripts/deploy.sh` removes the previous key only after
  `verify-keys` shows that no stored card needs it. The procedure is in
  [the deploy guide](infra/k8s/README.md#production-deploys).
- **[operational]** Define cryptoperiods and rotate keys on schedule and on suspected
  compromise. Keep existing records decryptable during rotation and verify that all
  retained data keys can be unwrapped before retiring the old wrapping key. If using
  lazy rewrapping, track migration of records that are rarely read. Keep an overlap
  window for tenant keys and enforce dual control and split knowledge for cleartext
  key operations.

## Data retention & purge (PCI-DSS Req 3)

- **[operational]** Set a retention period for card metadata, expired or consumed reveal
  tokens, and stale mandates. Schedule and verify purges across primary storage and backups.
- **[operational]** On card deletion, revoke the vault reference and scrub associated
  personal data and metadata. Verify removal from live systems and enforce the documented
  retention period for backups.

## CVV handling

- **[code]** The cache keeps a CVV vault reference for 1–60 minutes. The default is
  60 minutes, and configuration outside that range fails validation. With envelope
  encryption, the reference contains the encrypted value and wrapped key. With an
  external vault, Lockbox sends the TTL to the provider and Redis expires its local
  reference. After a successful reveal, Lockbox attempts to delete the provider value
  and the cached reference. Cleanup failures are logged.
- **[operational]** Merchants must remove CVV when payment authorization completes,
  including encrypted copies. Lockbox observes the reveal, while the payment processor
  determines when authorization completes. Verify deletion across the consumer, vault,
  cache, and any backups, including when provider deletion fails or the TTL expires.
  [PCI SSC guidance on card verification codes](https://www.pcisecuritystandards.org/faqs/1319/).

## Monitoring & incident response (PCI-DSS Req 10, 11)

- **[code]** Card reveal attempts are limited to 10 a minute per presented token and client
  address; every attempt, with or without a valid token, also counts toward the public limit
  of 100 requests a minute per client address.
- **[operational]** Alert on anomalous **per-tenant reveal rates** and on
  **authentication-failure** spikes. Export security metrics (reveal volume, auth
  failures, rate-limit hits) to the monitoring stack.
- **[operational]** Maintain a documented **incident-response and breach-notification
  plan** (roles, timelines, regulator/brand notification) and exercise it.
- **[operational]** Run a **vulnerability-management / patch** process: dependency
  audit, container image scanning, and SBOM generation run in CI (see
  `.github/workflows/ci.yml`); base images and actions are digest/SHA-pinned and tracked
  by Dependabot. Triage and remediate HIGH/CRITICAL findings on a defined SLA.

## Scope note (PCI)

The vault service, the hosted-fields origin, and any backend that consumes a card
reveal process cardholder data. Include the vault provider and these services in your
deployment's scope assessment. Configure and verify network segmentation for your
cluster. [Kubernetes deployment guide](infra/k8s/README.md).
