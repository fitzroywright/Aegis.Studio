# Reference Site deployment readiness

The standalone project is `Aegis.Studio.PublicSite` (`aegis-studio-public-site`), a Node 24 native HTTP service with plain browser assets. Studio initiates the WorkDay exchange, intake, catalog, availability, gallery publication and selection synchronization. Optional legacy quotation and gallery connections still initiate requests to Studio when configured. Their retirement is tracked in the [legacy inbound API audit](../LEGACY-INBOUND-RETIREMENT-AUDIT.md).

## Verify locally on the Mac

```sh
cd Aegis.Studio.PublicSite
npm ci
npm test
```

Run the Studio Web tests with .NET 10 and `STUDIO_TEST_POSTGRES` pointing only at a disposable local PostgreSQL database. `ReferenceGallerySyncTests` exercises failed uploads, lost responses, transactional review creation, revocation retry and selection acknowledgement replay. Run `npm test` from `tests/ui` for the UI suite. The full repository validation script is `scripts/Validate-ClientIntake.ps1`; it also restores and builds the solution. No cloud build is a substitute for Mac validation.

## Hosting requirements for AWS us-east-2

This repository supplies a Dockerfile, not an AWS deployment stack. Hosting and infrastructure remain an operations decision; no AWS resources are provisioned by these instructions. Build a revision-tagged image locally on the Mac for the chosen host's CPU architecture after review. The Dockerfile installs from the committed lockfile with `npm ci --omit=dev` and runs as the unprivileged `node` user.

Required runtime values:

```dotenv
NODE_ENV=production
HOST=0.0.0.0
PORT=8080
PUBLIC_DEMO_MODE=false
INTAKE_DB_PATH=/app/data/intake.sqlite
SESSION_SECRET=<unique random secret, at least 32 characters>
PUBLIC_API_PROVISIONING_TOKEN=<separate random secret, at least 32 characters>
PUBLIC_API_KEYS_JSON=[]
```

The container already sets `HOST=0.0.0.0`; direct local runs default to loopback. Container startup does not load `.env`; inject runtime values through the host's protected environment/secret store. `npm start` loads a local `.env` for development. Use Studio-initiated connections for new integrations. Verify existing optional upstream settings before changing a deployed environment.

Mount a persistent writable volume at `/app/data`, owned by the container's service user. SQLite stores gallery image BLOBs, attachments, credentials, intake, replay history and immutable selection submissions, using WAL and FULL synchronization. `WORKDAY_EXCHANGE_DB_PATH` optionally selects a separate persistent SQLite path; otherwise WorkDay shares `INTAKE_DB_PATH`. There is no S3 or PostgreSQL adapter in this service. Plan for a single application instance with local durable storage and SQLite-compatible locking; shared network storage and horizontal scaling have not been validated. Protect and test consistent online backups and restores; never copy only the active main database file while WAL is in use.

Configure DNS, HTTPS ingress, health checks (`GET /health`), body limits that permit 30 MB gallery uploads, storage capacity monitoring and backups. Browser assets use same-origin APIs; placing the browser site and API on separate origins requires additional work. Verify `GET /api/v1/openapi.json`. The current documented API origin is `https://api.bryanstudiosltd.com`.

Set `MALWARE_SCANNER_PATH` to a working clamscan-compatible executable if attachments must leave quarantine. The image does not install a scanner or signatures. Studio also requires `PublicSite__MalwareScannerPath` for attachment import.

## Provision credentials and enable Studio

Key provisioning uses the **`X-Site-Provisioning-Token` header**, whose value matches the site's `PUBLIC_API_PROVISIONING_TOKEN`. This bootstrap secret is not the ordinary Studio integration token and must never be sent to browser code or external developers.

- `POST /api/v1/admin/integration-keys` creates a named scoped credential and returns its secret once.
- `GET /api/v1/admin/integration-keys` lists metadata.
- `DELETE /api/v1/admin/integration-keys/{id}` revokes a credential.

Configure Studio through its protected server environment:

```dotenv
PublicSite__BaseUrl=https://api.bryanstudiosltd.com/
PublicSite__IntegrationToken=<managed integration key secret>
PublicSite__PollingEnabled=true
PublicSite__GalleryPushEnabled=true
PublicSite__BookingCatalogPublishingEnabled=true
PublicSite__SelectionPollingEnabled=true
```

All four worker flags default to disabled. The single configured token needs the scopes of the enabled features:

| Feature | Scopes |
| --- | --- |
| Intake and access-request polling | `intake:pull`, `intake:ack`, `gallery:access:pull`, `gallery:access:ack` |
| Gallery staging, publication and revocation | `gallery:publish` |
| Catalog and slots | `booking:catalog:publish`, `booking:availability:publish` |
| Photograph selection polling | `gallery:selections:pull`, `gallery:selections:ack` |
| Client identity proofs | `client:link` |

Publish actual Studio sessions, opening hours and resource-backed availability before accepting bookings. Studio continues to operate locally during API outages. Gallery errors are retained in `studio_gallery_exports.last_error`; failed export attempts rotate behind older pending work. Upload retries use stable publication/version IDs and skip bytes already stored. Review conversation/message creation and export state commit together; retries can recover the review conversation left by the earlier nontransactional implementation. Revocation failures retain the prior state and retry without stopping other revocations. Front Desk rechecks publication state, approval, Job state and client ownership before issuing a publish request, so stale access requests cannot republish revoked or reassigned galleries.

## Client ID proof and remaining identity blocker

Studio already has an Administrator-only Management UI and `/api/admin/gallery-client-links` routes to select an existing client, create a proof, inspect status and revoke an unused proof. Studio calls `/api/v1/admin/client-link-proofs` using its **`client:link` bearer scope**, not the bootstrap provisioning header. Codes expire after 15 minutes and are single use. Deliver the code through a verified private channel.

The signed-in client redeems the code with same-origin `POST /api/v1/client-link-proofs/redeem`. Ownership is checked using a server-side provider-subject/client binding. `CLIENT_BINDINGS_JSON` is a legacy server-side mapping, not a replacement for verified production identity.

The reference site supports configured Microsoft, Facebook, Yahoo and Google sign-in. The customer must also redeem a Studio-issued link code before accessing their galleries. Verify the selected identity provider and two-client isolation on the pilot host before inviting customers. Published gallery previews require configured watermark processing. The optional download bridge delivers individual originals to a linked customer after a fresh Studio financial release check. It uses the latest approved publication and the requested version. Gallery checkout and purchase-specific entitlements remain release blockers.

### Customer original downloads

Enable `PublicSite:CustomerDownloadsEnabled` and `PublicSite:FinalDeliveryExchangeEnabled` on Studio when the site credential has `gallery:delivery:publish`. The website requires a fresh grant for each permitted original version before streaming protected storage bytes. Expired, revoked, unpaid and otherwise unreleased files stay locked. Protected proofs remain available independently of delivery-grant freshness.

Configure `PUBLIC_GALLERY_ACCESS_DAYS` if new galleries need an access deadline. The expiration is recorded at publication and leaves the photographs in storage. Keep `GALLERY_TEMPORARY_TRANSFER_CLEANUP_ENABLED` disabled for the customer-facing site. The legacy cleanup switch is intended for a transfer-only installation that can discard its gallery copies after an acknowledgement or seven days.

## Controlled acceptance before release

Use test clients only. Verify restart persistence, partial media transfer, lost stage/publish/revoke responses, rollback/retry of review creation, cross-client denial, revocation and backups. Submit photograph selections, interrupt Studio after its local import but before API acknowledgement, restart and confirm exactly one stored snapshot and one staff message. Invalid client/publication/version combinations must remain unacknowledged and be investigated. Repeat with a later selection snapshot and verify the original remains immutable.

AWS deployment, infrastructure, a container build/runtime check, production identity and controlled live acceptance remain release prerequisites. This change does not deploy, publish an image or enable production workers. Review the feature branch before merging.

## Local verification recorded 2026-10-24

Environment: this Mac, Node v24.22.1, .NET SDK 10.0.402, disposable PostgreSQL 18 on loopback port 55439. No AWS operations or cloud builds were run.

- Reference Site: `npm test` — 27 passed, zero failed/skipped.
- Final affected Studio tests: `dotnet test Aegis.Studio.Web.Tests/Aegis.Studio.Web.Tests.csproj --no-restore -m:1` with the filter below and local PostgreSQL — 34 passed, zero failed/skipped. This builds Studio and its test project locally; all seven `ReferenceGallerySyncTests` execute against PostgreSQL.
- Full Studio Web suite with serialized test collections: 415 passed, 10 failed, zero skipped. Unchanged `main` (`ff089c8f057a9d623927addee425237b75e06a7e`) in a temporary local checkout: 408 passed, the same 10 failed, zero skipped. Existing outcomes match, with seven added passing gallery tests.
- Full UI suite after local `npm ci --ignore-scripts --no-audit --no-fund`: 188 passed, 87 failed, zero skipped. The same suite on unchanged `main`, using the same installed dependencies, has identical counts and failure names. The standalone browser change only corrects the selection receipt text; no Studio UI/CSS renderer was added.
- PowerShell validation script parses successfully and now uses `npm ci` for the Reference Site. `git diff --check` passes. The full solution validation script was not run.
- Docker is unavailable in this environment, so the image build, runtime listener, volume ownership and scanner integration still need a local container check on a Mac with Docker. Production provider authentication and controlled live acceptance remain unverified.

Affected Studio test filter:

```text
FullyQualifiedName~ReferenceGallerySyncTests|FullyQualifiedName~IntakeCompletionTests|FullyQualifiedName~FrontDeskBookingRequestTests|FullyQualifiedName~GalleryProofTests|FullyQualifiedName~BookingOverrideRulesTests
```

The broader failures are pre-existing and still block claiming a fully green repository. They include incomplete scheduling/messaging database fixtures, a preview reflection signature mismatch and unrelated UI expectations. The first parallel Web run also exhausted PostgreSQL lock memory; the recorded comparison uses `--settings /private/tmp/aegis-reference-tests.runsettings` with test collections serialized:

```xml
<RunSettings><xUnit><MaxParallelThreads>1</MaxParallelThreads><ParallelizeTestCollections>false</ParallelizeTestCollections></xUnit></RunSettings>
```

Local evidence: `/private/tmp/aegis-reference-results/` contains the baseline/full/final affected TRX reports; `/private/tmp/aegis-reference-ui.log` and `/private/tmp/aegis-reference-baseline-ui.log` contain the UI runs. These temporary files are not committed. Review and address the baseline suite failures separately before declaring the whole repository release-ready.

## Selection polling follow-up verification, 2026-10-24

Fresh local runs for the PR #258 follow-up independently reproduce the earlier baseline failures. The comparison checkout was clean, detached at fetched `origin/main`, `ff089c8f057a9d623927addee425237b75e06a7e`. Both checkouts used this Mac, Node 24.22.1, .NET SDK 10.0.402, the same installed UI dependencies and sibling Common projects. Database tests used a separate disposable PostgreSQL 18 cluster on `127.0.0.1:55440`, with isolated schemas and serialized xUnit collections.

| Local suite | Feature branch with follow-up | Unchanged main |
| --- | --- | --- |
| Studio Web, full suite | 418 passed, 10 failed, 0 skipped | 408 passed, 10 failed, 0 skipped |
| UI, full suite | 188 passed, 87 failed, 0 skipped | 188 passed, 87 failed, 0 skipped |
| Affected Studio filter above | 37 passed, 0 failed, 0 skipped | Not rerun separately |
| Reference Site | 29 passed, 0 failed, 0 skipped | Not rerun separately |

The full Web and UI runs match by **every failing test name and first error message**, with checkout paths normalized for UI errors. [Machine-readable comparison evidence](gallery-selection-baseline-evidence.json) records all 97 failures and their first errors. These suites remain failing; baseline equivalence does not establish that the unrelated behavior is correct.

Investigation of the 10 Web failures found two PostgreSQL `42601` errors from parameterized commands containing multiple statements, three missing `er.attendance_start_utc` column errors, two missing `studio_workflow_crew` table errors, one missing `external_message_id` column error, one missing `studio_schedule_entries` table error, and one stale reflection invocation of `MediaDerivativeWorker.Generate` with the wrong parameter count. The same names and errors occur on main. They concern existing SQL/schema setup and test invocation, outside the selection polling code.

The 87 UI failures consist of 21 missing-file errors (20 refer to the old root `roster-editor.js`, one to the old root `job-details.css`), 35 reference/type errors (including missing fixture globals and DOM elements, and the removed `StudioJobDetails.nextStep` function), and 31 assertion failures, including CSS ownership and legacy renderer expectations. The job-details stylesheet currently lives under `css/pages/`; `job-next-step.test.cjs` still calls the removed function. Matching baseline failures are recorded without changing these unrelated UI implementations or tests.

Polling retains its essential retry behavior: only a committed import is acknowledged; each item fails independently; subsequent pages still run; every new scan, including after restart or feed interruption, begins without a cursor. Cursors are scan positions, never durable success checkpoints. The follow-up rejects multi-page cursor cycles and malformed/noncanonical site cursors, requires the feed's `hasMore` flag, and checks cancellation before fetching or importing another item. Import uniqueness, transactional message creation and idempotent site acknowledgements are preserved.

New tests exercise 102 snapshots over three pages with simultaneous import and acknowledgement failures, a fresh worker retry, feed interruption after a committed import, timeout responses, cursor cycles, cancellation, site restart persistence, repeated acknowledgements and strict cursor parsing. Existing tests continue to cover snapshot/message rollback and changed-content rejection.

The request-direction audit traced Studio's `GalleryPushWorker`, `GallerySelectionWorker`, gallery administration and `PublicSiteClient`, plus all six Reference Site server modules and browser requests. Studio opens the HTTPS integration requests; redirects are disabled. The site exposes authenticated local store operations, contains no outbound fetch/request/connect calls or Kratos endpoint configuration, and serves a browser CSP with `connect-src 'self'`. The scoped HTTP selection handoff test and Studio handler host assertions passed. No Reference Site-to-Kratos integration was introduced or exercised; deployment networking was not inspected.

Commands used locally:

```sh
# Both checkouts; set STUDIO_TEST_POSTGRES to the disposable local database.
dotnet test Aegis.Studio.Web.Tests/Aegis.Studio.Web.Tests.csproj -m:1 \
  --settings /private/tmp/aegis-reference-tests.runsettings \
  --logger 'trx;LogFileName=feature.trx' --results-directory /private/tmp/aegis-gallery-results/feature
# Main also used -p:CommonRoot=/Users/fitzroyf.wright/Projects/Common.
# Settings: <RunSettings><xUnit><MaxParallelThreads>1</MaxParallelThreads><ParallelizeTestCollections>false</ParallelizeTestCollections></xUnit></RunSettings>
# The affected run used --no-build --no-restore and the filter above.
(cd tests/ui && npm test)
# Main used NODE_PATH pointing to the feature checkout's tests/ui/node_modules.
(cd Aegis.Studio.PublicSite && npm test)
git diff --check
```

Raw logs and TRX files are retained locally under `/private/tmp/aegis-gallery-*.log` and `/private/tmp/aegis-gallery-results/`. Sandbox-blocked initial build/listener attempts were rerun with local access; only completed runs are counted above. No PR merge, AWS operation, resource provisioning or cloud build was performed.

## Outbound quotation, final delivery and sandbox exchanges

Provision only the scopes that each Studio installation needs. Enable the corresponding Studio worker after the compatible website routes are reachable. Use the site's existing secured integration credential mechanism.

| Studio worker setting | Website scopes |
| --- | --- |
| `PublicSite__QuotationExchangeEnabled` | `quotations:publish`, `quotations:decisions:pull`, `quotations:decisions:ack` |
| `PublicSite__FinalDeliveryExchangeEnabled` | `gallery:delivery:publish` |
| `PublicSite__SandboxCheckoutExchangeEnabled` | `sandbox:checkout:pull`, `sandbox:checkout:ack` |
| `PublicSite__SandboxCommerceExchangeEnabled` | `sandbox:commerce:pull`, `sandbox:commerce:ack` |

Keep the customer origin in `PublicSite__WebBaseUrl` and the integration origin in `PublicSite__BaseUrl`. The quotation capability remains in the URL fragment. Studio publishes the capability hash, customer view and PDF, then releases held quotation email after publication succeeds. The site queues decisions durably and preserves their pending status until Studio acknowledges the exact event. Resend and supersession use the quotation series, revision and edit version. The customer capability also has a three-minute freshness bound.

Final-delivery grants contain the approved publication, client, exact version identifiers, a monotonic generation and an absolute expiration. The website never grants access for more than two minutes from Studio's authorization. It continues to verify linked client identity, publication availability, and the website download setting. Originals remain in private storage and stream through the existing authenticated routes. The website refuses new streams when the grant expires or its authorization is withdrawn. Bytes already delivered or a transfer already in progress cannot be recalled. If a delivery backend later issues a presigned URL, an already issued URL may remain usable until expiration unless the backend supports immediate revocation.

Sandbox requests stay in the website database until Studio acknowledges each event. The simulated checkout uses the existing isolated Studio simulator. The provider checkout accepts only the sandbox payment mode. Studio periodically verifies sandbox provider status over outbound connections, and purchase downloads require a fresh provider verification. Pending checkout responses state that Studio confirmation is outstanding.

Before cutover, verify the existing website flags and credential assignments, account for outstanding quotation links and active sandbox orders, and confirm that the staged website supports both the established routes and the new scoped exchanges. In an isolated deployment, prove the entire customer workflow with Studio ingress closed and only Studio-initiated exchanges allowed. Keep the previous website and Studio artifacts and database checkpoints for rollback.

## Shared PublicSite commissioning

The read-only preflight on 2026-12-27 found HTTP 200 from the shared site's health endpoint. Its OpenAPI document contained 26 paths. The combined Studio and PublicSite candidate preserved those 26 operation definitions and added 14 paths. Unauthenticated GET requests for quotation decisions, sandbox checkout events and WhatsApp events returned HTTP 404 on the shared site. Local Studio returned HTTP 200 from readiness with its existing database and live exchange workers disabled.

Atlas serves both Bryan’s public names through `/etc/nginx/conf.d/atlas-bryans.conf`. The active service is `atlas-bryans-reference.service` and its release pointer is `/srv/atlas/apps/bryans-reference-site/current`. The pointer resolved to deployed revision `340776615dce5838b0569e54c3c01b957e6544a2` during preflight. The existing `atlas-bryans-reference-backup.timer` calls `atlas-bryans-reference-backup.service`, which uses `/usr/local/libexec/atlas/backup-public-site.sh`. The timer had last fired at 01:20:04 UTC on 2026-12-27, and recent journal entries showed successful completion. Backup content, private object coverage and restore compatibility still require verification.

Before seeking approval for a live website update:

1. Identify the running artifact and deployed host procedures. Record the artifact digest, service definition, protected configuration references, Node runtime version, SQLite database paths, private storage locations and current website feature settings. Record counts and ages of queued events without copying customer payloads or credential values.
2. Check for outstanding quotation links, private delivery authorizations and sandbox orders. The outbound quotation worker can publish still-valid capability hashes, but the new customer handlers cannot resolve unpublished records. If active records exist, stage an additive release that preserves the existing customer handlers until authorized Studio backfill and verification, or agree on a cutover that preserves their availability. Rehearse with representative records before taking live traffic. Keep real payment providers and production WhatsApp controls unchanged.
3. Use the SQLite online backup API or a coordinated snapshot for every configured database, including a separate WorkDay database if present. Capture private media and object version references with the existing protected storage backup process. Verify database integrity and rehearse restoring the backups in isolation. Preserve the previous deployable artifact and protected configuration. Verify that it can reopen a migrated database before relying on binary rollback.
4. With approval, deploy the staged artifact with customer route switching and new consumers disabled until the relevant data is ready. Verify both website names, existing routes, shared API contracts and protected route authorization. Compare queue and publication counts with the preflight baseline. Leave the Meta callback unchanged.
5. On failure, stop the new workers and revert to the known-good artifact and configuration if tested against the current data. Preserve writes and newly queued events. If a restore is necessary, coordinate a write pause and reconcile post-backup data before resuming. Do not replace an active database with a pre-deployment snapshot while customer submissions continue.

The shared production feed has no acceptance-only boundary for the Studio credential. A different booking reference or a test marker does not stop the normal Local worker from receiving and acknowledging other customers' pending items. Keep Local intake and publication workers disabled against this feed. Use the existing synthetic HTTP and database test harness to verify writes, acknowledgments and idempotency without customer data. Live end-to-end verification requires an approved acceptance record and a route-by-route method that cannot drain shared queues, publish over live data, notify customers or settle payments. Running one Studio installation at a time is required for the shared feed, but does not isolate acceptance records.

### Atlas restore and rollback rehearsal, 2026-12-27

- The backup source is `/srv/atlas/data/bryans-reference-site/intake.sqlite`. Both intake and WorkDay use that file. The service creates a self-contained SQLite snapshot through the online backup API, includes committed WAL transactions, checks integrity, and publishes a SHA-256 sidecar. The effective timer runs at 14:45 Jamaica time Sunday through Friday and at 20:20 on Saturday. The script removes local backup files older than its 14-day retention window. The inspected S3 lifecycle rule applies to Cerberus, with no matching rule found for these PublicSite backups.
- The latest file, `public-site-20261227T012004Z.sqlite`, was 5,005,312 bytes, with a valid checksum, `integrity_check=ok` and zero foreign-key violations. Backup files were mode 0600 in the service-owned mode 0700 backup directory on encrypted EBS. The S3 object used KMS encryption. The backup was restored into a mode 0700 Atlas rehearsal directory and booted in a private network namespace using clean settings and an ephemeral rehearsal session secret.
- The rehearsal delta is `aegis-publicsite-rehearsal-delta.tar.gz`, SHA-256 `65b89f4730a16704d9eb8814014452557ec80da480fa9804d2066cb8003ed0bd`. It overlays deployed PublicSite revision `340776615dce5838b0569e54c3c01b957e6544a2` with candidate source from the combined work based on Studio revision `709d368f456497279e3a9701d3420397e2c943be`. The candidate has no release commit yet.
- The candidate returned HTTP 200 on health, the website home page and OpenAPI. All 26 existing path definitions matched and 14 paths were added. The old release reopened the migrated database, returned HTTP 200 on the same checks and served its 26 paths. Existing intake, gallery, media-reference, booking, identity, payment and WorkDay rows compared equal to the backup. SQLite integrity remained good. In a second isolated copy, the candidate committed a synthetic enquiry and deduplicated a replay. The prior release read that same enquiry after the application rollback.
- The backup contains five gallery records, 93 original references and 93 preview references in SQLite, with media bytes held in private S3. It contains ten promotional-media metadata rows and zero attachment rows. The gallery bucket blocks public access, has versioning and AES256 encryption enabled, and has no lifecycle policy. The SQLite backup carries no quotation documents. Quotation documents and authorization must come from the authoritative Studio through the scoped publication exchange.
- The backup contained three published, unrevoked, unexpired gallery records, all marked as final-delivery available in stored metadata. The deployed site has neither the quotation nor the gallery authorization upstream setting, so the old customer handler cannot fetch a quotation or authorize an original download through those upstream integrations. This does not establish whether externally issued storage links exist. Read-only checks found zero current unexpired quotation capabilities and zero published linked gallery exports in both Atlas Studio and Aegis. Repeat these counts and verify the three gallery previews and correct delivery authority before approving a cutover.
- Allow one PublicSite service restart for a live code swap and a second restart for rollback if necessary. Actual interruption on the live ingress has not been measured. Keep the existing release and switch back to its pointer against the same migrated database if health or customer link checks fail. The rehearsal demonstrated preservation of newly received data through that path.
- After an approved deployment, verify public health and the OpenAPI delta from Local and check unauthenticated denial on new integration routes. Keep Local live polling, acknowledgment, publishing and sending disabled. Exercise mutating exchange scenarios on the isolated Atlas restore with synthetic fixtures, or use individually authorized records only where access and effects can be bounded to those records. Do not enable a shared feed worker to test one record. Where the feed cannot isolate a record, defer production write acceptance to a separately approved procedure.
- S3 metadata checks confirmed every referenced original and preview and all six ready promotional assets were present, versioned and encrypted. The four other promotional rows were already marked removed. No object bodies were copied. The restored candidate returned HTTP 401 for unauthenticated quotation, sandbox and WhatsApp feed requests and for an unauthenticated customer gallery request.
- The restored credential inventory and deployed static configuration contained zero active credentials with the complete scope set for any new exchange. Confirm the selected existing shared credential and approve its least-privilege scope changes before enabling workers. Keep customer identity and Meta settings unchanged during the PublicSite upgrade.

### Phase 1 pre-deployment gate

| Installation | Current deployment | Observed health | Recovery evidence |
| --- | --- | --- | --- |
| Local Studio | `ltd.thinkingmachines.local-studio`, combined development candidate based on `709d368f456497279e3a9701d3420397e2c943be`, shared PublicSite HTTPS origin, live workers disabled | Readiness HTTP 200 | Existing LaunchAgent saved. PostgreSQL archive restored successfully into a private disposable cluster with 243 application tables. |
| Atlas Studio | `atlas-studio.service`, reported version 1.0.45.9 at revision `709d368f456497279e3a9701d3420397e2c943be`; active release directory `4c6415c502544716144b5407d81d01e51e659892bd3a26a031f7860ad65a2e37` | HTTPS readiness HTTP 503 | Protected archive restored successfully into a private disposable cluster with 243 application tables. Refresh the checkpoint before activation. |
| Aegis Studio | `aegis-studio`, release `1.0.45.9-709d368f`; PostgreSQL and OpenBao services active | HTTPS readiness HTTP 503; PostgreSQL accepted connections | Protected archive in `/var/backups/aegis-legacy-retirement.xkrubp` restored successfully into a private disposable cluster with 243 application tables. Refresh the checkpoint before activation. |
| Shared PublicSite | `atlas-bryans-reference.service`, revision `340776615dce5838b0569e54c3c01b957e6544a2` | HTTP 200 | SQLite and media evidence and same-database rollback rehearsal above. Capture a consistent pre-cutover backup after approval. |

Exact publication-ID joins found no matching workflow publication or gallery export in either Atlas Studio or Aegis Studio for each of the three active PublicSite galleries. Ownership remains unclassified. Preserve their existing verified identity bindings, metadata and protected media. The current site has original-download upstream authorization unset. Do not grant download permission from its stored final-delivery marker. Confirm the authoritative owner and an operator-authorized authenticated continuity test before approving cutover.

The candidate source has no PublicSite-to-Studio client. Live Atlas still permits TCP connections from the PublicSite service identity to the Studio and PostgreSQL loopback ports. No unit-level IP filter was configured. A private network namespace on Atlas verified that an iptables OUTPUT policy scoped to the PublicSite UID denied new connections to the mock Studio listener, preserved established website replies, and left other users' access intact. Before production activation, stage the owner-scoped policy against loopback, directly connected and private subnets, and current Studio public addresses. Account for IPv4 and IPv6. Limit any resolver and existing instance-metadata exceptions to their precise destinations and ports. Verify HTTPS, DNS, S3, and configured identity and media integrations before applying a matching policy to the live service. Keep a rollback path that removes only the PublicSite rule and chain. No live network policy was changed during rehearsal.

Aegis is the designated production consumer. Local and Atlas must keep shared production pulling, acknowledgments, publication and notifications disabled during acceptance. A common credential cannot enforce ownership among independent Studio databases. Treat incompatible or missing application scopes as a deployment gate. Enable only the scopes required by the workflows being commissioned. The documented historical Meta callback is on Studio. The live Meta configuration and provider acceptance remain unverified. Preserve the existing handler until that cutover is separately approved and verified.

The Mac candidate passed 737 PostgreSQL-backed Web tests, seven Domain tests, 721 UI tests and 81 PublicSite tests, with zero failures and zero skips in the successful runs. The first full Web run failed 17 cases because the disposable PostgreSQL cluster exhausted its lock table. A fresh test cluster with `max_locks_per_transaction=512` completed the suite. The calendar fixture now uses a fixed midweek date so its next-day event stays inside the displayed week. The UI rerun used the Mac Chrome runtime with permission to start. The changes do not require an adjustment to live PostgreSQL settings.

### Phase 2 configuration handover

The intended Thinking Machines names are `studio.thinkingmachines.ltd`, `studioweb.thinkingmachines.ltd` and `api.thinkingmachines.ltd`. The intended Bryan’s names are `studio.bryanstudiosltd.com`, `web.bryanstudiosltd.com` and `api.bryanstudiosltd.com`. The two public hostname pairs initially use the existing PublicSite on Atlas. Verify Aegis against its approved API name before a separate hosting migration. DNS aliases alone do not separate databases, queues, credentials or customer data. Dedicated Bryan’s hosting, DNS changes and any Meta coexistence work require separate approval.

### Phase 1 checkpoint and shared credential preparation

A fresh protected Atlas checkpoint was created at `/srv/atlas/publicsite-phase1-checkpoint.t1WgeIQU` on 2026-12-27 at 08:22 UTC. It contains a standalone 5,005,312-byte SQLite snapshot, a verified checksum, the prior release pointer, service definition and protected copies of the PublicSite configuration and Nginx routing. SQLite integrity and foreign-key checks passed. The snapshot retained three intake records, three change records, five galleries and 186 gallery object references. Refresh the backup immediately before a future cutover if live data has moved on.

The current active Bryan’s credential candidate is the managed identity labeled `Aegis Studio transition`. Its existing permissions are `intake:pull`, `gallery:access:pull`, `gallery:selections:pull`, `bookings:read`, `availability:read`, `gallery:read`, `gallery:publish` and `client:link`. A conditional scope-only update was rehearsed against a separate copy, preserving the identity, secret hash, all existing permissions and other credentials. The live credential is unchanged. Use only the groups for workflows commissioned in the active release:

| Exchange | Additional scopes |
| --- | --- |
| Quotations | `quotations:publish`, `quotations:decisions:pull`, `quotations:decisions:ack` |
| Final delivery | `gallery:delivery:publish` |
| Mock checkout | `sandbox:checkout:pull`, `sandbox:checkout:ack` |
| Sandbox commerce | `sandbox:commerce:pull`, `sandbox:commerce:ack` |
| WhatsApp | `whatsapp:events:pull`, `whatsapp:events:ack`, `whatsapp:media:pull` |

Production acknowledgment of existing intake, gallery requests and gallery selections requires `intake:ack`, `gallery:access:ack` and `gallery:selections:ack` respectively. These are existing contract permissions absent from the transition credential. Add them only when the corresponding Aegis production workers are accepted and authorized to acknowledge. Do not extend the independent historical Studio or WorkDay credentials.

Local uses Bryan’s shared origin with all relevant live worker flags disabled. The running Atlas Studio still uses its separate `studioapi.thinkingmachines.ltd` origin. On the final Atlas release, keep live Bryan’s queue and publication workers disabled while pointing at the shared origin. No worker or credential settings were changed at this checkpoint.

The fresh snapshot confirmed that each of the three active galleries has zero unrevoked customer identity links. A customer sign-in alone cannot establish continuity for these galleries. Confirm the authoritative owner and obtain explicit permission for the verified identity to be linked to each gallery before testing. Do not infer ownership from storage metadata or create, revoke or regenerate a link as part of discovery.

Aegis is already pointed at `api.bryanstudiosltd.com`. Its existing intake polling, gallery publication and selection polling are enabled, with catalog publishing disabled. That baseline was observed without changing the settings. Confirm that the deployed credential and the intended acknowledgment scopes align before enabling new exchanges or allowing any additional installation to connect with live workers.

The fresh checkpoint includes a mode 0600 S3 version manifest. Metadata checks verified all 93 originals, 93 previews and six ready promotional assets. The manifest checksum passed. No private object bodies were copied.

### Gallery removal and live PublicSite cutover, 2026-12-27

- The three approved gallery records matched the historical and live snapshots exactly and had no active identity links. The pre-removal checkpoint is `/srv/atlas/publicsite-gallery-removal.HGJ28TP7`. It contains a verified SQLite snapshot, selected records, version references and an independent restore rehearsal. The 138 original and preview references were unique to the three galleries. All 138 files were backed up with matching version identifiers and SHA-256 checksums on encrypted Atlas storage. The backup bucket denied a version-pinned copy, so the protected local copy was used. Production S3 objects and versions remain intact.
- The supported gallery revocation endpoint returned HTTP 200 and verified state `Revoked` for all three galleries. Their anonymous content and download requests were denied. Fourteen million bytes of media remain recoverable from the protected checkpoint. The post-removal SQLite comparison found only the expected three publication-state changes. Other galleries and 16 related or unrelated tables matched. Restore individual records only after authorization and revalidation of identity and delivery rights. Do not restore the entire pre-removal database over live data.
- The rollback baseline is `/srv/atlas/publicsite-post-revocation.xqbeyRoq`. The live PublicSite activated the rehearsed delta at 08:35:07 UTC. The exact deployed directory suffix is `phase1-65b89f4730a16704d9eb8814014452557ec80da480fa9804d2066cb8003ed0bd`. The 26 existing OpenAPI path definitions plus 14 new paths are live, the public home page and health endpoint worked, and database integrity passed. The restart produced two unsuccessful samples at 0.2-second polling. The existing credential retained all eight old permissions and received the 11 rehearsed scopes. An authenticated WhatsApp status request reached the deliberately disabled service, while an invalid credential returned HTTP 401. No provider callback or queue acknowledgment changed.
- Persistent Atlas egress protection activated at 08:36:11 UTC. `atlas-bryans-publicsite-egress.service` installs UID-scoped IPv4 and IPv6 OUTPUT rules, and the PublicSite unit masks the PostgreSQL Unix socket directory. PublicSite-identity checks denied Atlas Studio and PostgreSQL loopback connections, Atlas public Studio ingress and Aegis private ingress. Website HTTPS, DNS resolution and the existing private S3 path worked. The service restart produced at least one transient HTTP 502. To roll back only the egress change, remove the service drop-in, stop the egress unit to remove its own rules, reload systemd and restart PublicSite. Application rollback uses the previous release pointer against the same post-revocation database, so it does not restore access to the revoked galleries.

### Corrective release gate for permanent import rejection

Deploy the compatible PublicSite first. The OpenAPI contract preserves its 40 paths and adds `POST /api/v1/intakes/{id}/import-rejection` with the dedicated `intake:reject` scope. Authorize the production scope separately and keep development and demonstration credentials independent. A Studio administrator can confirm rejection and enter an audit reason in **Admin → Diagnostics → Website Imports**. Only eligible failed, unimported records can be rejected. The staff audit lists the actor, reason, source event, revision, time and synchronization correlation. Aegis retries the outbound disposition until PublicSite confirms the same event and correlation.

The PostgreSQL and SQLite changes are additive. Rollback preserves both disposition tables and all later customer writes. When rolling either application back past support for rejection, suspend affected intake polling before startup so an older feed or recovery scan cannot reintroduce terminal events. Resume with the corrective versions and verify the pending dispositions. Preserve all source records and existing acknowledgment revisions. The supported workflow has no automatic reopen.

### Audited scope amendment

Use the existing server provisioning authority to PATCH `/api/v1/admin/integration-keys/{id}` with `addScope` set to `intake:reject` and the operator's authorization reason. The operation applies only to active credentials that already have intake polling and acknowledgment permissions. It preserves the credential identity and secret and appends no other permission. The grant and its timestamp, reason and provisioning authority are stored together in `intake_rejection_scope_audit`. Repeating the grant leaves its original audit record intact. Keep the provisioning token inside its existing protected runtime.
