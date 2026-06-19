# Security Policy

Lockbox handles cardholder data. Treat every change as security-sensitive.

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

## Scope note (PCI)

The vault service, the hosted-fields origin, and any backend that consumes a card
reveal are within the cardholder data environment (CDE). Keep that set minimal and
network-segmented. This is a compliance program, not only code.
