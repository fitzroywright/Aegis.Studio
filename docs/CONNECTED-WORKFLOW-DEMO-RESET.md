# Studio demo reset

Studio Management offers Generate Demo Data and Reset and Regenerate. These require an authenticated Studio Administrator. Outside Development, set DemoData__Enabled=true.

DemoData__AllowDestructiveReset is no longer required or checked.

Reset and Regenerate requires the confirmation phrase REMOVE STUDIO DEMO DATA and Storage__FactoryResetExclusiveRoot=true. The configured bucket or filesystem root must be dedicated to Studio.

The reset validates database cleanup before deleting files. For S3, Studio uses Common.Storage.IStorageBucketReset.PurgeBucketAsync, which purges the dedicated bucket including orphan objects outside the logical prefix. For filesystem providers, Studio enumerates keys, permanently purges each key and verifies the listing is empty. A purge failure stops the database reset; storage deletion may already be partial.

After storage purge, the reset clears Studio business data and preserves Unassigned, staff/security/configuration and the active progress record. It then runs the full demo generator: jobs, schedules, clients, messages, payments, eight Job Templates, ten graph scenarios, two Work Order Templates and at least 40 people photographs for every demo job.

Generate Demo Data and Reset and Regenerate use the same full reset-and-rebuild coordinator. In a demo-enabled installation, all Studio business records are disposable, including manually created jobs and bookings with no seed provenance. Clear/Remove uses the same guarded factory reset without regenerating. Neither operation bypasses administrator authorization, explicit confirmation, the exclusive-storage requirement or database reset preflight.

## October 12 storage capability correction

Common.Storage S3FileStorage exposes IStorageBucketReset, not IStorageLifecycle. Studio previously required IStorageLifecycle even though its error message advertised dedicated-bucket purge. The corrected dispatcher accepts and calls IStorageBucketReset while retaining the filesystem path.

Update Common.Storage/main alongside Aegis.Studio before building and deploying. No manual TrueNAS purge is required for the S3 provider after deploying the correction. The legacy AmazonS3 adapter does not expose bucket reset; use the S3 provider configuration.

Four focused regression tests cover bucket-only capability acceptance and dispatch, cancellation forwarding, exclusive-root refusal, unsupported-provider refusal and failure propagation. The .NET SDK is unavailable in this editing environment; these tests have not been executed here. Run locally:

~~~powershell
dotnet test Aegis.Studio.Web.Tests --filter FullyQualifiedName~FactoryResetStorageTests
~~~

Live S3 reset/regeneration remains a deployment acceptance check. No external bucket purge or deployment was performed by this change.


## Gallery handoff

Studio requires the Manifest gallery provider and Public Site transfer. Set
`ClientGallery__Provider=Manifest` and `PublicSite__GalleryPushEnabled=true` with
the configured HTTPS API and browser origins and a scoped gallery integration
credential. Keep the reference site's preview processing enabled. Customer email
uses the existing verified Studio sender and monitored Reply-To configuration.
Digital delivery requires the current live publication and a queued customer
notification. The normal finance release and required-deliverable checks still
apply.

For a connected demo, `PublicSite__DemoGalleryPublicationEnabled=true` stages the
synthetic publication examples and publishes the live example during regeneration.
A successful regeneration with this setting confirms those states against the
configured Public Site. Regeneration replaces Studio business data and media.

The administrator-only **Open Demo Preview** action requires
`PublicSite__DemoGalleryPreviewEnabled=true` in Studio Development or Demo and
`PUBLIC_STUDIO_DEMO_PREVIEW_ENABLED=true` on the paired Public Site. It shows
bundled synthetic proofs in the customer gallery renderer through a time-limited
staff session. The Public Site rejects publication of these preview-only proofs.
The external integration emergency stop disables both preview and publication.

### Preview deployment check

Deploy the matching Studio and Public Site releases. A reachable homepage alone
does not confirm staff preview support. After deploying, check that the website
serves `/staff-gallery/{gallery-id}/` and that an unauthenticated POST to the API’s
`/api/v1/galleries/status` returns an authentication error. A route-level 404
indicates that the configured reference site is running an older release or
routing the request to the wrong service.

Studio issues a single-use staff link after verifying the client, current
approval and publication state. The reference site exchanges the link for a
short read-only session. If a staged gallery lacks protected previews after
an upgrade, enable protected preview processing and use the reference site’s
existing gallery preview backfill operation before opening the preview again.
