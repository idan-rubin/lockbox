# Lockbox HTTP API

Lockbox 0.3.0 serves six public endpoints under `/api/v1` and five hosted-fields
endpoints under `/api/iframe`. Configure the vault origin without either prefix.
Upgrading from 0.2.0 requires a [card metadata migration](infra/k8s/README.md#upgrading-card-metadata).
If you still use 0.1.x, follow the [v1 upgrade checklist](infra/k8s/README.md#switch-to-the-v1-api).

## Authentication

| Caller  | Headers                                                                                 |
| ------- | --------------------------------------------------------------------------------------- |
| Server  | `x-api-key` with the tenant secret and `x-user-id` with the authenticated customer's ID |
| Session | `x-lockbox-session` with the `client_token` returned by the session endpoint            |
| Reveal  | `Authorization: Bearer <reveal_token>` and the same `x-user-id` used for the mandate    |

Keep tenant keys and reveal tokens on the backend. The backend authenticates the
customer and checks their approval before creating a mandate. Derive the user ID
from the signed-in account. Use a stable, opaque identifier without personal data.
Lockbox accepts IDs up to 128 characters without spaces or control characters. A public key cannot authenticate a request.

Send JSON bodies with `Content-Type: application/json`. For requests without a
body, omit that header. Successful calls below return HTTP 200 and JSON.

## Public API

| Method and path                                 | Caller            | Purpose                           |
| ----------------------------------------------- | ----------------- | --------------------------------- |
| `POST /api/v1/session`                          | Server            | Start a wallet session            |
| `GET /api/v1/wallet/payment-methods`            | Session or server | List saved cards                  |
| `POST /api/v1/mandate/create`                   | Server            | Record an approved purchase       |
| `POST /api/v1/wallet/request_card_reveal_token` | Server            | Request a single-use reveal token |
| `GET /api/v1/wallet/reveal_card_details`        | Reveal            | Redeem the token                  |
| `POST /api/v1/session/revoke`                   | Session           | End a wallet session              |

### Start and end a session

Start a session with an empty POST. The response contains `client_token` and
`expires_at`, an ISO 8601 timestamp. Sessions last 15 minutes by default.
Pass the token to the [wallet SDK](README.md#embed-the-react-form) through an
authenticated endpoint in your app. Request a fresh token when it expires.

At logout, send the session token in `x-lockbox-session` with an empty POST to
the revoke endpoint. It returns `{"status":"ok"}` for a revoked or expired
session. A signature that the replica cannot verify can return HTTP 401.
Discard the token in the client as well.

### List saved cards

The response is an array, empty when the customer has no saved cards. Each entry
includes `id`, `lastFourDigits`, `cardType`, `expiryDate` (`MM/YY`), `isDefault`
and `isCvvValid`. The fields `cardHolderName` and `cvvAvailableUntil` can be
absent or null. Card names load in parallel with a shared five-second deadline.
A failed or timed-out read leaves that name null. The card remains available for
deletion. A reveal still requires readable metadata when the card has a metadata
reference. Use `id` as the mandate's `card_id` to select
a specific card.

### Create a mandate

The following example uses the customer's default card.

```json
{
  "product": "Monthly donation",
  "price": 50,
  "currency": "USD",
  "merchant": "Example charity",
  "merchant_link": "https://example.org",
  "product_description": "December donation",
  "mode": "test"
}
```

The first six fields are required. The merchant link must use HTTP or HTTPS.
The optional `mode` accepts `test`, `sandbox` or `live` and defaults to `live`.
Add a saved card UUID as `card_id` to bind the mandate to that card. Otherwise
Lockbox selects the default card when issuing the reveal token.

The response contains `mandate_id`, `request_id` and `created_at`. Keep
`mandate_id` for the next call.

### Request and redeem a reveal token

Send `{"mandate_id":"<mandate UUID>"}` to the token endpoint. Lockbox returns
`reveal_token` and `expires_at`. The default token lifetime is five minutes.
The token stops working earlier if its issuing key expires or is revoked.
If the vault returns `cvv_expired`, collect a new CVV with the hosted fields
before retrying.

Redeem the token with the reveal headers above. The response contains
`card_number`, `card_exp` (`MM/YY`), `card_cvv` and `card_holder`. It can also
include `email`, `zip_code`, `billing_address`, `city` and `state`.
Pass the result directly to your processor. Keep card details and tokens out of
logs, browser responses and agent prompts. A successful reveal consumes the
mandate, token and CVV. Never assume a failed response means the token is reusable.

## Hosted fields and card management

The [hosted fields](apps/hosted-fields) collect card details on an isolated origin.
Use the session header in the browser. A backend using server authentication can
also call the routes marked **Session or server**. Replace `:id` with a saved card UUID.

| Method and path                      | Caller            | Request and response                                 |
| ------------------------------------ | ----------------- | ---------------------------------------------------- |
| `POST /api/iframe/tokenize`          | Session or server | Save a card and return `paymentMethod`               |
| `POST /api/iframe/cvv`               | Session only      | Send `cardId` and `cvv`, receive `cvvAvailableUntil` |
| `GET /api/iframe/cards`              | Session or server | Return the [saved card list](#list-saved-cards)      |
| `DELETE /api/iframe/cards/:id`       | Session or server | Remove a card and return `{"status":"ok"}`           |
| `POST /api/iframe/cards/:id/default` | Session or server | Select the default card and return `{"status":"ok"}` |

Tokenization requires `card_number`, `card_exp` (`MM/YY` or `MM/YYYY`) and
`card_holder`. Optional fields are `cvv`, `email` and a `billing` object with
`line1`, `city`, `state`, `zip_code` and `country`. The returned `paymentMethod`
contains `id`, `cardType`, `lastFourDigits` and `expiryDate`. For a saved card,
the CVV endpoint accepts a three- or four-digit string and returns its expiry
time. It rejects requests that include a tenant key.

Keep card numbers and security codes in their designated fields. Tokenization
returns `400 validation_error` for a field containing the submitted card number,
even when surrounded by other digits. In names and billing fields, the check
ignores spaces and punctuation between digits. In email addresses, it keeps
digit groups on either side of `@`, `.` or `/` separate. Other 13–19 digit
candidates must have a recognized card prefix and pass Luhn to be flagged.

The API also rejects copies of the submitted CVV and common security-code labels
such as `CVV123`, `CVV is 123`, `CSC 123` and `123 CVV`.
A three- or four-digit field is allowed for postal codes and a three-digit field
for numeric country codes, provided the value differs from the submitted CVV.

Saving a card returns `400 validation_error` when the user or tenant reaches a
[card limit](SECURITY.md#monitoring--incident-response-pci-dss-req-10-11). Deleted
cards count toward both user and tenant storage limits until purged.

By default, a tenant's keys and sessions share 100 tokenization attempts per
minute. Operators can adjust this limit. Invalid card numbers and expired cards
count toward it. On `429`, wait for the interval in `Retry-After` before retrying.

## Errors and health checks

For API errors, branch on `error.code` in the JSON response. For example,
`cvv_expired` returns 400, an invalid session returns 401, an inactive tenant
can return 403, a missing card or mandate returns 404, and an already used mandate
returns 409. Respect rate limits (429) and handle service unavailability (503).
See the [error codes](packages/types/src/errors.ts), [public schemas](packages/types/src/api.ts)
and [hosted-fields schemas](packages/types/src/iframe.ts).

Use `GET /healthz` for liveness and `GET /readyz` for readiness. Both are
outside the API prefixes and require no authentication. Readiness returns 503
when a dependency is unavailable.
