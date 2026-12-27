# WhatsApp PublicSite migration

The product has two sites and three DNS names. Bryan’s public site and API use `web.bryanstudiosltd.com` and `api.bryanstudiosltd.com`. The private staff application uses `studio.bryanstudiosltd.com`. Both public names serve the same PublicSite application. Studio initiates HTTPS requests to PublicSite and continues to initiate outbound sends to Meta.

## Shared commissioning configuration

Local, Atlas and Aegis use their existing independent PostgreSQL databases. During commissioning, all three use the existing Bryan’s PublicSite at `https://api.bryanstudiosltd.com`, existing integration and Meta credentials, the same Meta app, WABA and registered phone number, and one PublicSite event queue.

Only one Studio installation may have live polling or sending enabled during a controlled test. Disable polling and sending on the previous installation and verify that its worker has stopped before enabling the selected installation. Keep unrelated shared website intake, publication, payment and notification operations isolated during these tests. Use disposable synthetic fixtures for automation. Do not run fixtures against the live queue or send to real customers.

Acknowledgment is global to the shared queue. An event acknowledged by Local or Atlas is consumed for Aegis as well. Studio deduplicates inside its own database. Conversation state, delivery correlation and spending history in one database cannot account for actions performed in another database. Shared configuration does not enforce the one-installation rule. Reconcile pending work, delivery receipts and recorded spending before switching. These limitations are accepted for commissioning and will be addressed after the Meta coexistence issue is resolved.

## Deployment settings

Studio uses `PublicSite:BaseUrl`, `PublicSite:IntegrationToken` and `PublicSite:WhatsAppExchangeEnabled`. The optional `PublicSite:WhatsAppPollSeconds` defaults to eight seconds. Keep live settings inactive until maintenance and Meta approvals have been granted. The existing simulator and outbound sender and budget settings continue to govern their respective paths. The transport reuses the existing Studio event inbox and deduplication keys.

On the shared PublicSite configure:

- `PUBLIC_WHATSAPP_WEBHOOK_ENABLED`
- `PUBLIC_WHATSAPP_APP_SECRET` and `PUBLIC_WHATSAPP_VERIFY_TOKEN` through protected runtime settings
- `PUBLIC_WHATSAPP_SENDERS_JSON` containing the authorized `accountId` and `phoneNumberId` pairs
- `PUBLIC_WHATSAPP_MEDIA_STAGING_ENABLED`, the authorized existing `PUBLIC_WHATSAPP_MEDIA_ACCESS_TOKEN`, and `MALWARE_SCANNER_PATH` for scanned private media staging
- `PUBLIC_WHATSAPP_GRAPH_VERSION` where the selected provider version differs from the default

Extend the existing site integration credential with `whatsapp:events:pull`, `whatsapp:events:ack`, and `whatsapp:media:pull`. The callback is `https://api.bryanstudiosltd.com/api/webhooks/whatsapp`. Exclude query strings and raw payloads from proxy logging on this route. Apply per-source ingress rate limits and retain TLS verification. Do not route it to Studio.

The v1 status route reports queue receipt, acknowledgment, backlog and review counts. Studio records retrieval and acknowledgments through its existing PublicSite status store. PublicSite stores the queue and staged original bytes in private SQLite tables. The backup must capture the consistent database including its pending WAL state. Preserve pending events and media during transfer. Imported staged bytes expire after 30 days. Acknowledged webhook payloads are cleared after 30 days. Their event identity and acknowledgment tombstones remain for deduplication. Review-state and unacknowledged data require operational review and explicit disposition. Scoped operators can list review metadata and retry supported events without exposing customer message bodies.

Restore the PublicSite data and protected deployment settings together during a handover. Keep the existing public names where practical, re-verify Meta callback ownership, and confirm that only the selected Studio polls or sends. Preserve the previous website artifact, Studio artifact and Meta callback settings for rollback. Do not drain the shared queue from a second installation during rollback.

Meta documents the HTTPS challenge and signing of the exact request payload. [Meta webhook documentation](https://developers.facebook.com/docs/graph-api/webhooks/getting-started/)

## Verification and release gates

The Mac tests verified signed webhook challenge and receipt handling, wrong-account rejection, retry-safe duplicate delivery across a PublicSite restart, separate read and delivery receipts, scoped acknowledgments, and scanned media staging with provider identity and digest checks. PostgreSQL messaging tests verified acknowledgment-loss replay and the existing budget and messaging paths. The voice test passed separately with the installed Mac codecs and a generated silent Opus fixture.

The current live webhook remains in Studio until the shared PublicSite receiver and Studio polling have passed controlled acceptance. Keep the legacy retirement prerequisite and the WhatsApp branch separate until local integration acceptance completes. Production callback, credentials, sending, billing tests and maintenance still require authorization.
