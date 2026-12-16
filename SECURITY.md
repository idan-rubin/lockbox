# Security Policy

Lockbox handles cardholder data. Treat every change as security-sensitive.

Below, **[code]** marks controls enforced in this repository and **[operational]** marks
controls that are policy/process and must be enforced by the deployment environment.
Operators are responsible for assessing their deployment against PCI DSS.

## Reporting a security issue

Send the affected version, expected behavior, and a reproduction using synthetic
data through GitHub's [private reporting form](https://github.com/idan-rubin/lockbox/security/advisories/new).

## Hard rules

- **No real card data anywhere.** Source, tests, fixtures, logs, screenshots, and CI
  must only ever contain network test card numbers (e.g. `4242 4242 4242 4242`).
- **Never log** PAN, CVV, reveal tokens, or secret keys. Logging is redaction-enforced.
- **Protect card numbers and metadata at rest.** The vault seals the name, email and
  billing fields separately from the card number. Each record is bound to its tenant,
  card and purpose. Listing cards opens only the metadata and returns only the name
  from it. PostgreSQL rejects writes to the former plaintext columns.
- **CVV is transient.** Use the shortest window needed for authorization. See the
  [CVV handling requirements](#cvv-handling) below.
- **Reveal is privileged.** A single-use reveal token is short-lived, audited and bound
  to the issuing secret key, tenant, user, mandate and card. Only a server secret key can mint it.
- **Isolated hosted fields** — card inputs render only on the dedicated fields origin;
  host applications must never receive or proxy raw card data.

## Trust model

See the [API reference](API.md#authentication) for the headers each route accepts.

- **[code]** A tenant's secret key is enough to reach that tenant's stored cards. With it a
  caller can mint a session for any of the tenant's users, submit a CVV with that session,
  declare a mandate and request the reveal token. The CVV step and the mandate are therefore
  not an independent barrier against someone who holds the secret key.
- **[code]** The protections around the key carry the weight. The key is generated in the
  vault and shown once, and stored only as a hash. It can be rotated with an overlap, revoked
  and limited to source address ranges. A tenant can be suspended. Each tenant has a daily
  reveal cap with a warning before it is reached. Every key issued, rotated or revoked with
  the admin commands, every change of a tenant's status and every reveal leaves an audit row.
  Keys imported with `scripts/seed-tenant.sh` leave none. The sections below describe each of
  these.
- **[operational]** Keep the secret key on the tenant's backend. A browser is given a session
  token, never the key.

## Host pages that embed the card form

- **[code]** The card form accepts messages only from the window that embeds it, and only from
  an origin in the configured allowlist. It trusts the first initialisation message from
  such an origin: the session token in that message decides which user a card is saved for,
  and from then on the form takes commands from that origin only. The form shows the card
  fields. It does not show the account.
- **[operational]** A host page must therefore be free of script injection, and must start the
  form only with the signed-in user's own session. The host page should show the cardholder
  which account the card is being saved to.
- **[code]** The form's content security policy allows scripts from the form's own origin
  only, connections to the form's origin and the vault API only, and embedding by the listed
  origins only. Its style policy allows inline styles. The headers are listed in
  [the deploy guide](infra/k8s/README.md#images).

## Audit logging & retention (PCI-DSS Req 10)

- **[code]** The vault records an audit event when a mandate is created, a session token is
  minted or revoked, a nonempty card list is requested, a card is saved, made the default
  or deleted, a CVV is submitted, a reveal token is minted, a reveal succeeds or fails,
  a tenant reaches its daily reveal cap, and a sign-in fails. Each of these is logged as
  `audit_event` and, with PostgreSQL configured, inserted into `reveal_events`. Each change
  made with `issue-key`, `rotate-key`, `revoke-key`, `set-tenant-status` or
  `release-card-reservation` leaves a row as well.
  The vault also records each reservation listing and retention purge. `verify-keys`,
  `rewrap-keys` and `scripts/seed-tenant.sh` leave none.
- **[code]** A row holds the tenant, the user bound to the credential or token, the actor,
  mandate and card IDs, event, outcome, reason code, client address, request ID and time.
  The actor is `key:<key id>`, `session:<session id>`, `admin-cli` for admin commands or
  `system` for the purge. It is empty for a reveal or failed sign-in. A token is named
  by the first eight characters of its hash. Rows exclude PANs, CVVs and raw tokens.
  Use a stable opaque customer identifier in `x-user-id`. Never use a credential, payment
  detail or personal information as an identifier.
- **[code]** Failed sign-ins and failed reveals leave `presented_user_id` empty. A known
  reveal token supplies the bound user ID from storage. Only a verified match can populate
  `presented_user_id` on a successful reveal or a reveal cap check. General audit logs omit
  both user ID fields. Request logs use the method and route template, excluding raw URLs
  and headers.
- **[code]** Hosted fields disables access logs in nginx and on its Traefik route.
  **[operational]** Check that upstream proxies and log collectors also omit request
  paths, queries, headers and bodies.
- **[code]** A failed reveal is stored also when the presented token is unknown, up to the
  limit below. That row has no tenant or user. It keeps the token-hash prefix and client address.
- **[code]** Every failed sign-in is logged as `auth_failed` with a reason code, the client
  address and the request id. Each vault process stores at most 20 a minute from one client
  address as `auth_failed` rows. It stores at most 600 rows a minute in all for failed
  sign-ins with a key or session it never issued and for failed reveals whose token names no
  tenant, counted together. A failed sign-in with a key or session it issued (revoked,
  expired, from outside the key's ranges, of a tenant that is not active) counts only against
  the limit of its address. Beyond
  either limit the event is logged and not stored: its `auth_failed` or `reveal_failed` line
  carries `recorded: false` and `unrecorded`, the number left out since the process started.
- **[code]** A successful reveal returns `503` and no card data when its audit row cannot be
  written; the reveal token and the mandate stay used. For every other event a failed write
  does not fail the request. Each failed write is logged as `audit_write_failed` with the
  event, the error type, the database's code and the number of failed writes since the
  process started. The `audit_event` line is written before the row, so the event is still in
  the log.
- **[code]** The vault only adds audit rows. Its retention purge deletes them once they are
  older than `LOCKBOX_AUDIT_RETENTION_DAYS` (default 400; the vault refuses to start with a
  value below 365).
- **[operational]** The persistence sink must provide **integrity protection**
  (hash-chaining, WORM storage, or signed forwarding to an append-only SIEM) so the
  trail is tamper-evident. Retain audit records for **at least 12 months**, with the
  most recent **90 days immediately available** for investigation. Forward audit events
  to a centralized SIEM with alerting, and alert on `audit_write_failed` (see Monitoring &
  incident response).

## Admin & API-key management (PCI-DSS Req 7, 8)

- **[code]** Tenants and API keys are managed with commands run in a vault pod:
  `kubectl -n lockbox exec deploy/vault-api -- node dist/admin.js <command>`. Each change
  made with one of the commands below writes an audit row with the actor `admin-cli`.
  A revocation or tenant status change queues its audit event in the same transaction.
  If delivery fails, retry the command to record the pending event with its original time.
  Scheduled maintenance also retries pending events and logs `admin_audit_delivery_failed`
  if it cannot finish.
  - `issue-key --tenant <uuid> [--name <text>] [--mode live|test] [--allow-cidr <cidr>]...`
    creates the tenant row when it is missing, generates the secret key inside the vault,
    stores only its hash and prints the key once. Repeat `--allow-cidr` for each range.
  - `rotate-key --key-id <uuid> [--overlap-hours <n>]` (default 24) issues a replacement with
    the same tenant, mode and address ranges and lets the old key expire after the overlap.
  - `list-keys --tenant <uuid>`, `revoke-key --key-id <uuid>` and
    `set-tenant-status --tenant <uuid> --status active|suspended`.
- **[operational]** These commands have no sign-in of their own. Whoever may `kubectl exec`
  into the `lockbox` namespace may run them, so the cluster's access control and sign-in
  protect this path. Grant `exec` in that namespace only to the people who administer
  tenants.
- **[code]** A key can be revoked, and limited to source address ranges when it is issued. No
  command gives a key an expiry on request: only `rotate-key` sets one, on the old key. A
  revoked or expired key, or a key used from outside its ranges, gets `401 Invalid API key`.
  A tenant has a status; a tenant that is not `active` gets `403 Tenant is not active`.
- **[code]** The vault rechecks the issuing key and tenant in the same transaction that
  creates or consumes a reveal token. If revocation commits first, the key can no longer
  mint a token. If minting commits first, `revoke-key` expires the new token along with
  all other open tokens for the tenant. A token also stops working when its key expires.
- **[code]** A reveal with a reveal token of a tenant that is not `active` is refused before
  anything is used up, with the `401` that an unknown token gets. It leaves a `reveal_failed`
  row with the reason `tenant_not_active`.
- **[code]** A session token carries the id of the secret that signed it and of the API key
  that minted it. The session stops working when that key is revoked or expires, or its
  tenant is suspended. A session can also be revoked before it expires
  (`POST /api/v1/session/revoke`). If a replica cannot verify the token's signature,
  logout returns `401` and revocation is unconfirmed. Retry against a replica with the
  current signing keys. `POST /api/iframe/cvv` accepts only a session token, not
  the secret key.
- **[code]** `LOCKBOX_SESSION_PREVIOUS_SECRET` (optional) is accepted for verifying sessions
  only, so the session secret can be changed without ending open sessions. The steps are in
  [the deploy guide](infra/k8s/README.md#rotating-the-session-secret).
- **[code/dev-only]** The `LOCKBOX_SEED_*` env bootstrap that seeds a tenant + key pair
  exists for local development and e2e only. The vault refuses to start in production when
  one of them is set. `scripts/seed-tenant.sh` stays for importing keys that already exist:
  the tenant id must be a UUID and each key at least 32 characters. New keys should come from
  `issue-key`.

## Key management lifecycle (PCI-DSS Req 3)

- **[operational]** The key-encryption key (KEK) is held in an **HSM or Vault transit
  engine and is non-exportable** — it never leaves the boundary. In production set
  `LOCKBOX_KMS=transit` (`local` is dev-only).
- **[code]** The vault refuses to start in production with the local KMS. The key service
  (`LOCKBOX_TRANSIT_ADDR`) and an external vault (`LOCKBOX_VAULT_URL`) must be https in
  production and whenever a database is configured. Requests to them do not follow redirects.
- **[code]** With `LOCKBOX_TRANSIT_AUTH=kubernetes` the vault signs in to the key service with
  the pod's service account token and works with the short-lived token it gets back, signing
  in again before that token runs out. With `LOCKBOX_TRANSIT_AUTH=token`, the default, it
  uses the long-lived `LOCKBOX_TRANSIT_TOKEN`; in production it then logs a warning when it
  starts.
- **[operational]** For the Kubernetes sign-in, bind the role in the key service only to the
  `vault-api` service account in `lockbox`. Allow only encrypt and decrypt on the one
  Transit key. See [the deploy guide](infra/k8s/README.md#per-environment-configuration).
- **[code]** The envelope provider encrypts each value with a fresh data key and stores
  the ciphertext together with the KMS-wrapped data key. A wrapped key or a stored record
  whose nonce or tag has an unexpected length is rejected.
- **[code]** A vault can hold one previous local key beside its KMS
  (`LOCKBOX_KMS_PREVIOUS_KEY_ID`, `LOCKBOX_KMS_PREVIOUS_SECRET`). It only decrypts.
- **[code]** Before the vault listens, it wraps and unwraps a throwaway data key with its
  current key, checks both references on each stored card, and tries up to three wrapped
  data keys for each key it holds. It refuses to start if the round trip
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

- **[code]** Deletion removes the CVV and card number first. The vault then deactivates
  the card, clearing its default status, number reference, last four digits and expiry.
  With envelope storage this step clears the encrypted metadata too. With an external
  vault, the inactive row keeps the opaque metadata reference until deletion succeeds.
  A failed cleanup logs `card_metadata_cleanup_pending`. The scheduled and manual purge
  retry these deletes, and retention skips rows with pending cleanup.
- **[code]** Every vault replica runs a purge one minute after it starts and then every 24
  hours. It deletes reveal tokens that expired more than `LOCKBOX_RETENTION_DAYS` ago
  (default 90), mandates older than that which no reveal token names, deleted cards last
  changed before that which no mandate or reveal token names, and audit rows older than
  `LOCKBOX_AUDIT_RETENTION_DAYS`. It never deletes an active card.
  `node dist/admin.js purge` runs the same purge by hand. Every run leaves a `data_purged`
  audit row with its counts, also a run that failed; a failed scheduled run is logged as
  `data_purge_failed` and the next one still happens.
- **[operational]** Deletion and the purge are ordinary deletes in the live database. Copies
  in database logs and backups are not touched: set a retention period for those, enforce it
  and verify it.
- **[operational]** Choose `LOCKBOX_RETENTION_DAYS` and `LOCKBOX_AUDIT_RETENTION_DAYS` to
  match the retention period your deployment documents, and check the `data_purged` rows to
  verify that the purge runs.

## CVV handling

- **[code]** The cache keeps a CVV vault reference for 1–60 minutes. The default is
  60 minutes, and configuration outside that range fails validation. With envelope
  encryption, the reference contains the encrypted value and wrapped key. With an
  external vault, Lockbox sends the TTL to the provider and Redis expires its local
  reference. Submitting a new CVV for a card deletes the previous one from the provider.
- **[code]** A reveal returns the card only after the CVV has been deleted from the provider
  and from the cache. If either delete fails, the reveal returns `503` and no card data. The
  failure is logged (`cvv_vault_delete_failed` or `cvv_session_delete_failed`) and audited as
  `reveal_failed` with the reason `cvv_delete_failed`. Deleting a card deletes its CVV too.
- **[operational]** Merchants must remove CVV when payment authorization completes,
  including encrypted copies. Lockbox observes the reveal, while the payment processor
  determines when authorization completes. Verify deletion across the consumer, vault,
  cache, and any backups, including when provider deletion fails or the TTL expires.
  [PCI SSC guidance on card verification codes](https://www.pcisecuritystandards.org/faqs/1319/).

## Monitoring & incident response (PCI-DSS Req 10, 11)

- **[code]** Card reveal attempts are limited to 10 a minute per presented token and client
  address; every attempt, with or without a valid token, also counts toward the public limit
  of 100 requests a minute per client address.
- **[code]** A tenant may make `LOCKBOX_REVEAL_DAILY_CAP` successful reveals in a UTC day
  (default 1000). The vault counts them in the audit trail when a reveal token is requested
  and again at the reveal. Once the cap is reached the request gets `429`, and the vault logs
  the error `reveal_cap_reached` and stores an audit row of that name. From 80 percent of the
  cap it logs the warning `reveal_volume_alert` with the tenant, the count and the cap. When
  the count cannot be read, the request gets `503` and the vault logs
  `reveal_count_unavailable`. Concurrent reveals can exceed the daily cap.
- **[code]** `LOCKBOX_TENANT_TOKENIZATION_ATTEMPTS_PER_MINUTE` sets the number of card
  save attempts per minute across a tenant's keys and sessions (default 100).
  Authenticated attempts count after request schema validation, including invalid
  card numbers and expired cards. Address and credential limits apply separately.
  Excess requests receive `429`.
- **[code]** A user can hold `LOCKBOX_MAX_CARDS_PER_USER` active cards (default 20).
  A tenant can hold `LOCKBOX_MAX_CARDS_PER_TENANT` active cards (default 10,000).
  Storage limits include active cards and deleted cards until purged. The defaults of
  200 rows per user (`LOCKBOX_MAX_CARD_ROWS_PER_USER`) and 20,000 per tenant
  (`LOCKBOX_MAX_CARD_ROWS_PER_TENANT`) rise to match higher active limits. An explicit
  row limit below its corresponding active limit prevents startup. Each save reserves
  capacity against all four limits before contacting the vault. A full quota returns `400`.
- **[code]** The client address in rate limits, in audit rows and in the check of a key's
  address ranges is taken from the forwarded headers of the proxies listed in
  `LOCKBOX_TRUST_PROXY`. Production requires that list, as addresses or CIDR ranges.
- **[code]** `/readyz` answers only `ok` or `degraded`. Which dependency failed is in the log
  line `readiness_degraded`.
- **[code]** A failed database query is logged as its type, the database's code and the place
  it was raised, never with the statement or its values. A failed connection to the database
  is logged the same way, without its message, which can hold the address. Errors of the
  cache client are logged as `redis_error` with their type and code, at most once in 10
  seconds. Text fields of the mandate and card requests refuse control characters; such a
  request gets `400`.
- **[operational]** Alert on anomalous **per-tenant reveal rates** and on
  **authentication-failure** spikes. The vault has no metrics endpoint: build the alerts and
  the security metrics (reveal volume, auth failures, rate-limit hits) from its log lines,
  among them `reveal_volume_alert`, `reveal_cap_reached`, `auth_failed`, `audit_write_failed`,
  `readiness_degraded` and `data_purge_failed`.
- **[operational]** Maintain a documented **incident-response and breach-notification
  plan** (roles, timelines, regulator/brand notification) and exercise it.
- **[code]** CI (`.github/workflows/ci.yml`) audits the production dependencies and fails on
  high or critical advisories. It builds both images, scans them and fails the build on high
  or critical issues that have a fix, and produces an SBOM for each image, also when the scan
  fails. Base images are pinned by digest and actions by commit SHA, and Dependabot tracks
  both. Both images take operating system updates at build time and run as a non-root user.
  The vault image ships without npm, npx, corepack and yarn.
- **[code]** The wallet workflow checks the tag against the SDK version and requires
  successful `main` CI on the tagged commit. The read-only build uploads a tarball.
  Only the publish job has package write access. It checks the run's `wallet-release`
  approval, tag, package metadata and SHA-256 digest, then publishes that tarball with
  package scripts disabled.
- **[code]** Only a repository administrator can publish container images. The workflow
  requires a manual run on the matching version tag and successful `main` CI for that commit.
  The publish job checks the administrator's permission before checkout and refuses reruns.
- **[operational]** Protect `main` and restrict creation of `v*` and `wallet-v*` tags to
  release administrators. Block tag updates and deletion. Restrict each
  [release environment](infra/k8s/README.md#release-a-version) to its own tags.
  The wallet workflow requires a reviewer on `wallet-release`. A tagged commit
  supplies the workflow itself.
- **[operational]** Run a **patch-management** process: rebuild and redeploy so that running
  images pick up updates, and remediate what the scan and the dependency audit report on a
  defined SLA.

## What the operator must provide

The repository does not do the following. Each one is the operator's job.

- **[operational]** **Backups.** Nothing here takes or restores a backup of the database.
  Restore one in a test before you rely on it.
- **[operational]** **Image signing and provenance.** `scripts/deploy.sh` builds and pushes
  the images and pins the cluster to the registry digest of what it pushed. Nothing here
  signs an image, checks a signature or records provenance.
- **[operational]** **The key service's role and policy.** The vault only signs in and calls
  encrypt and decrypt; the role, its binding and its policy are set in the key service.
- **[operational]** **Cluster access control for the admin commands.** See Admin & API-key
  management above.
- **[operational]** **Removing old data from database logs and backups.** See Data retention
  & purge above.

The code has the following limits. Plan for each one.

- **[code]** **Readiness and the key service.** With the envelope provider `/readyz` does not
  ask the key service. A pod stays ready while the key service is down, and requests that
  need a key fail.
- **[code]** **Sign-in to the key service.** With `LOCKBOX_TRANSIT_AUTH=kubernetes` the vault
  signs in again once when the key service refuses a token that it used before. It does not
  sign in again when a fresh token is refused, and when the sign-in for a new token fails it
  does not go on with the old token, which may still be valid. The request fails, and the
  next one signs in again. At start-up the vault stops instead, and the pod starts again.
- **[code]** **The first purge of a large backlog.** It is slow for mandates. Their reveal
  tokens were deleted just before, and until the database refreshes its statistics each
  batch of mandates reads whole tables.
- **[operational]** **Upgrading from plaintext card metadata.** Stop old writers before
  upgrading. The first API start migrates existing rows. Historical copies in logs,
  replicas and backups need separate retention controls. See the
  [upgrade procedure](infra/k8s/README.md#upgrading-card-metadata).

## Scope note (PCI)

The vault service, the hosted-fields origin, and any backend that consumes a card
reveal process cardholder data. Include the vault provider and these services in your
deployment's scope assessment. Configure and verify network segmentation for your
cluster. [Kubernetes deployment guide](infra/k8s/README.md).
