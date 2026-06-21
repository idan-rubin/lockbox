# Security Policy

Lockbox handles cardholder data. Treat every change as security-sensitive.

Below, **[code]** marks controls enforced in this repository and **[operational]** marks
controls that are policy/process and must be enforced by the deployment environment.
PCI-DSS v4.0 requirement numbers are cited where they map naturally.

## Reporting a vulnerability

Report suspected vulnerabilities privately to the maintainers. Do not open a public
issue for security reports. Do not include real cardholder data in any report.

## Hard rules

- **No real card data anywhere.** Source, tests, fixtures, logs, screenshots, and CI
  must only ever contain network test card numbers (e.g. `4242 4242 4242 4242`).
- **Never log** PAN, CVV, reveal tokens, or secret keys. Logging is redaction-enforced.
- **No plaintext PAN at rest** in our datastores — only opaque vault references and
  non-sensitive metadata (last4 / brand / expiry).
- **CVV is transient** — stored only for the configured window (default 60 minutes),
  never persisted beyond it. Storing CVV after authorization is prohibited.
- **Reveal is privileged** — single-use, short-lived, bound to (tenant, user, mandate,
  card), and audited. Only the server secret key can mint a reveal token; the public
  key can never reveal.
- **Isolated hosted fields** — card inputs render only on the dedicated fields origin;
  host applications must never receive or proxy raw card data.

## Audit logging & retention (PCI-DSS Req 10)

- **[code]** Every reveal-token mint and every reveal attempt (success or failure) is
  written to an **append-only** audit trail (`reveal_events`). Records are insert-only;
  the application never updates or deletes them. Records carry no PAN/CVV and no raw
  reveal token — only a short non-reversible token-hash prefix that correlates events,
  plus tenant/user/mandate/card ids, outcome, requester IP, and request id. Each event
  is also emitted as a structured log line for SIEM forwarding.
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
- **[code]** Data is protected with envelope encryption: a per-record data key is wrapped
  by the KEK; only opaque references + wrapped keys are stored.
- **[operational]** Define **cryptoperiods** and rotate keys on schedule (and on
  suspected compromise). Rotation uses **lazy re-wrap** — records are re-wrapped under the
  new KEK on next access — so rotation needs no bulk re-encryption outage. Enforce
  **dual-control / split-knowledge** for any clear-text key operations. Tenant key
  rotation uses **overlap windows** so in-flight references remain decryptable during
  the transition.

## Data retention & purge (PCI-DSS Req 3)

- **[operational]** A scheduled job purges **expired/consumed reveal tokens** and
  **stale mandates** on a defined cadence. CVV is purged automatically by its TTL.
- **[operational]** Card deletion **scrubs all associated PII/metadata** and revokes the
  vault reference. Document the retention period for card metadata per business/legal
  need; data is not retained longer than required.

## CVV / sensitive authentication data (SAD) (PCI-DSS Req 3.2)

- **[code]** CVV is **transient**: stored only in the TTL-bound cache, never written to
  the durable datastore, and removed on authorization completion. The configured TTL
  (`LOCKBOX_CVV_TTL_MINUTES`) is subject to a **server-enforced hard cap** — a larger
  value is clamped, not honored — bounding the maximum SAD-retention window.
- **SAD-retention justification:** CVV is retained only for the brief window between
  capture and authorization, which is the sole permitted reason to hold SAD, and is
  destroyed once authorization completes. SAD is never stored post-authorization.

## Monitoring & incident response (PCI-DSS Req 10, 11)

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
reveal are within the cardholder data environment (CDE). Keep that set minimal and
network-segmented (Kubernetes NetworkPolicies default-deny ingress and egress; see
`infra/k8s/`). This is a compliance program, not only code.
