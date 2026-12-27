# Aegis.Studio Production Readiness

This document describes the runtime requirements for deploying the existing Studio feature set as an operational system rather than a demo.

## Required configuration

Do not place production passwords, Microsoft Graph client secrets, booking HMAC secrets, Slack/Teams webhooks, or database credentials in source control.

Provide these from the deployment secret store/environment:

- `ConnectionStrings__Studio`
- `MicrosoftGraphEmail__ClientSecret`
- notification provider secrets/webhooks as applicable

The remaining scoped Public V1 integrations use their configured `BookingApi__Clients__<client-id>__Secret` only when called. Core readiness has no mandatory Booking HMAC credential check.

Configure explicit durable storage paths for production:

- `Storage__AttachmentsPath`
- `Storage__GalleriesPath`
- `Storage__MediaArchivePath`

Local fallback storage is supported for a single-server installation, but an explicit backed-up path is strongly recommended. Multi-server deployment requires shared durable storage.

## HTTPS and reverse proxy

Production defaults require HTTPS. If Kestrel receives HTTPS directly, leave `Security__TrustForwardedProto=false`.

If TLS terminates at a trusted reverse proxy, configure the proxy to set `X-Forwarded-Proto: https` and set `Security__TrustForwardedProto=true`. Do not enable this when untrusted clients can connect directly to Kestrel.

## Production protections now enabled

Studio applies:

- correlation IDs on requests and responses;
- generic production error responses instead of stack traces;
- HSTS on HTTPS production responses;
- anti-framing, no-sniff, referrer, permissions, and baseline CSP headers;
- request-size limits;
- PostgreSQL-backed rate limits for login, Public V1 and public galleries;
- mutation audit records without storing request bodies or secrets;
- public gallery original downloads disabled by default;
- explicit authorization on sensitive email/security/account endpoints;
- explicit Job permission checks for P O S sale retrieval, completion, void, and refund routes;
- liveness and readiness endpoints;
- workflow failure inspection, log inspection, retry, and cancellation controls.

## Operations endpoints

Anonymous health probes expose status only:

- `GET /health/live`
- `GET /health/ready`

Administrators can inspect detailed readiness and operational audit history:

- `GET /api/admin/operations/readiness`
- `GET /api/admin/operations/audit?count=200`
- `GET /api/admin/studio-status` includes website synchronization enablement and the most recent recorded success per channel for the current website origin. Those timestamps record completed exchanges. Temporary website outages do not determine core readiness.

Workflow operations:

- `GET /api/workflow-operations/summary`
- `GET /api/workflow-operations/failed`
- `GET /api/workflow-operations/waiting`
- `GET /api/workflow-operations/runs/{runId}/log`
- `POST /api/workflow-operations/runs/{runId}/retry`
- `POST /api/workflow-operations/runs/{runId}/cancel`

## Before go-live

Run:

```powershell
dotnet restore
dotnet build -c Release
dotnet test -c Release
```

Then start the application with `ASPNETCORE_ENVIRONMENT=Production` and verify `/health/ready` returns HTTP 200.

Back up PostgreSQL and all configured attachment/gallery/media storage. Restore tests should be performed before treating backups as operationally valid.

Microsoft Graph should remain enabled in production. A not-ready Graph configuration is surfaced by the readiness check when Graph is enabled but credentials are missing.

Public booking HMAC authentication must have at least one configured client secret. Replay protection is persisted in PostgreSQL.

## Remaining infrastructure responsibility

Application hardening does not replace deployment controls. The production host should still provide OS patching, firewalling, TLS certificate renewal, PostgreSQL backup/monitoring, log collection, storage monitoring, and process supervision/restart.


## Studio 1.0 pilot dependencies

Use the reviewed Studio commit and the exact Common revisions in `security-baseline.json`. Configure the Studio PostgreSQL connection, persistent ASP.NET key ring, private attachment and gallery storage, public-site and API URLs, and the scoped credentials used by the enabled integration workers. Configure HTTPS, public host allowlists, persistent SQLite storage and private gallery object storage for the reference site. Enable and verify the intended customer identity and employee sign-in providers for the installation. Verify Studio and reference-site health before opening access.

Existing direct booking payment confirmation URLs require the `payments.confirm` scope, body-bound Public V1 signing, and a matching `BookingApi:Clients:<client>:VerifiedPaymentProvider` setting. Configure these only for trusted adapters that independently verify captured funds. Legacy path-only signatures require a client upgrade.

The isolated demo supports a digital-photo cart, verified simulated payments and purchase-specific downloads for the bundled sample files. See the [demo checkout runbook](STUDIO-MOCK-GALLERY-CHECKOUT.md). The production online checkout and purchase-specific entitlements, full connected customer lifecycle and pilot-environment recovery acceptance remain open. Keep live processing disabled. Powertranz provides technical integration documents and a sandbox to qualified merchants and integration partners. WiPay publishes Jamaica sandbox and live environments, requires a verified business account with credentials for live processing, and documents server-to-server webhook verification. Obtain the merchant-specific access, confirm the enabled capabilities, and run the provider and acquirer acceptance process before enabling either provider. Store only secret references in ordinary configuration. [Powertranz developer onboarding](https://powertranz.com/developers) · [WiPay environments](https://docs.wipayfinancial.com/platforms-and-environments) · [WiPay webhooks](https://docs.wipayfinancial.com/webhooks)

For an authorized pilot deployment, back up PostgreSQL and media together, take a consistent SQLite backup, and record package, configuration and secret-reference versions. Rehearse the restore with separate database, object storage and configuration. Use the Studio-only deployment procedure and deploy the reviewed reference-site image through its existing runbook. Verify readiness, identity, synchronization, publication and financial reconciliation before opening customer access. For rollback, restore the prior compatible application package and runtime configuration while retaining database writes and media. Restore database or media backups only as part of an authorized recovery after assessing newer writes. See [Studio runbook](RUNBOOK.md) and [reference-site deployment](public-site-v1/DEPLOYMENT.md).

Keep Pixieset available until the customer workflow passes acceptance. Inventory galleries and access settings using owner exports, download photographs from authorized collections, and export customer favorites where needed. Store any access metadata securely, map galleries to verified Studio client identities and approved jobs, and check photo counts and selections on a sample before migrating the rest. Reissue access using Studio's customer identity flow. Gallery checkout, direct customer downloads, and print fulfillment still block retirement. [Pixieset gallery downloads](https://help.pixieset.com/hc/en-us/articles/115003594212-Your-client-s-download-experience) · [Pixieset favorites activity](https://help.pixieset.com/hc/en-us/articles/115002991071-Reviewing-favorite-activity) · [Pixieset folder metadata export](https://help.pixieset.com/hc/en-us/articles/31178129650957-Using-folders-to-share-and-organize-galleries)
