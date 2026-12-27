# Legacy Studio Public V1 integration

This document describes the legacy API hosted by Studio. It is preserved for existing integrations. The independent reference website now hosts its own [Public website API](public-site-v1/INTEGRATION.md); Studio polls that API and pushes gallery copies outward. Do not give this legacy contract to developers implementing the new website intake flow.

The rollout and remaining integration dependencies are tracked in the [retirement audit](LEGACY-INBOUND-RETIREMENT-AUDIT.md).

## Installation configuration

Use the existing Common.Secrets provider to provision `BookingApi:Clients:website:Secret`. Keep this secret on the website server. Configure explicit scopes; an authenticated Studio cookie does not authorize V1 integration requests.

```json
{
  "BookingApi": {
    "Clients": { "website": { "V1Scopes": ["gallery.downloads.authorize"] } }
  },
  "ClientGallery": { "Provider": "Manifest" },
  "PublicApi": {
    "Webhooks": {
      "Targets": {
        "website": {
          "Url": "https://www.example.com/webhooks/studio",
          "SecretName": "PublicApi:Webhooks:website:Secret",
          "Events": ["booking.received", "booking.confirmed", "gallery.published", "gallery.updated", "final.delivery.available"]
        }
      }
    }
  }
}
```

Provision the webhook signing secret separately through Common.Secrets. Destinations are installation configuration, use HTTPS and do not follow redirects. No SaaS tenant platform is introduced. No destination was configured or contacted during implementation.

OpenAPI: `/api/public/v1/openapi.json`. Source: `Aegis.Studio.Web/PublicApi/public-v1.openapi.json`.

## Integration authentication

Signed gallery integration requests use these headers:

- `X-Studio-Client`: configured client key, such as `website`.
- `X-Studio-Timestamp`: integer Unix seconds, within five minutes of Studio.
- `X-Studio-Nonce`: a fresh value for every HTTP attempt, including retries.
- `X-Studio-Signature`: lowercase hexadecimal HMAC-SHA256.
- `Idempotency-Key`: supply it when a commerce operation requires a stable retry key.

The signed UTF-8 canonical string is six lines, with no final newline:

```text
UPPERCASE_METHOD
/api/public/v1/path?exact=query
TIMESTAMP
NONCE
lowercase_sha256_of_exact_request_body_bytes
IDEMPOTENCY_KEY_OR_EMPTY
```

The signature binds the method, complete path/query, payload and idempotency key. GET signs the SHA256 of an empty body. Studio persists consumed nonces and rejects replays. Cookies cannot substitute for signatures. A fresh nonce/signature combined with the original idempotency key retries the same business operation safely.

## Retired routes

The branch removes Studio's Public V1 booking submission and status routes, and its bearer-token gallery and selection routes. The independent website continues to accept submissions in its existing API. Studio retrieves those records and acknowledges durable imports. Website-issued customer links and Studio-initiated gallery and selection exchanges remain in use.

## Errors and compatibility

Errors use `{ "code": "...", "message": "...", "requestId": "..." }`. Handle 400/401/403/404/409/413/415/429/503. Retry transport/503/429 responses with a fresh signature and the same business idempotency key; respect `Retry-After`. Do not retry corrected facts using an old key. JSON requests are limited to 64 KiB and public V1 has an independent persisted rate limit.

Contract tests check the remaining OpenAPI routes and response shapes against the historical baseline. The branch explicitly excludes the retired booking and bearer-gallery routes.

## Webhooks

Webhook envelopes contain `schemaVersion`, stable `id`, `type`, `occurredAt`, and externally permitted `data`. Delivery is at least once. Persist event IDs and apply business effects exactly once at the receiver.

Verify HMAC-SHA256 over:

```text
TIMESTAMP
EVENT_ID
exact_request_body
```

Headers are `X-Studio-Timestamp`, `X-Studio-Event-Id`, `X-Studio-Signature`. Reject stale signatures, invalid HMACs and an event ID reused for different facts. A valid duplicate gets a success response after durable deduplication. Timestamp changes on retry, while the event ID and envelope stay fixed.

Studio stores events and per-destination delivery attempts in PostgreSQL, leases work across processes, retries with bounded exponential delay, and records endpoint acceptance/failure. Operations Management shows status and direct Job links. Endpoint acceptance means the receiver accepted the webhook; it does not prove a human read it. An availability event is advisory: always recheck final download authorization, which may have changed after the event was queued.

## Website project

[Aegis.Studio.PublicSite](../Aegis.Studio.PublicSite/README.md) implements the independent Node website and describes its local run and deployment settings. The obsolete V1 proxy example was removed. The outbound webhook signing and delivery contract above remains available.
