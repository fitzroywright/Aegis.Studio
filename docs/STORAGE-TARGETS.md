# Studio Storage Targets

Aegis.Studio uses `Common.Storage.IFileStorage` for application-managed files. The selected target applies to:

- job and conversation attachments;
- Studio in-app message attachments;
- workspace gallery originals, previews, thumbnails and publication manifests;
- Media asset/version content.

The raw Media Archive remains a separate filesystem/archive target because it represents camera/archive verification rather than ordinary application object storage.

## Provider selection

Set `Storage:Provider` to one of:

- `LocalFolder`
- `NetworkFolder`
- `SharePoint`
- `AzureBlob`
- `S3` (S3-compatible; TrueNAS/Synology/AWS-compatible endpoints)

The application is otherwise provider-neutral.

### LocalFolder

```json
"Storage": {
  "Provider": "LocalFolder",
  "Local": {
    "RootPath": "D:/AegisStudio"
  }
}
```

For development the repository default uses `.`, resolved from the Studio content root, so the existing `Storage/...` and `VersionStore/...` layout remains valid.

### NetworkFolder

`NetworkFolder` is a production deployment option only. Configure it in `appsettings.Production.json` or production deployment configuration; do not place NetworkFolder settings in base or Development configuration.


#### Guarded Linux NFS 4.1

For an NFS deployment set both `Storage:NetworkFolder:NfsMount` (absolute Linux mountpoint) and `Storage:NetworkFolder:ExpectedNfsSource` (the exact server and export shown in mountinfo). Set `Storage:NetworkFolder:RootPath` to an existing private directory below the mount. Set `Storage:MediaArchivePath` to its existing `media-archive` subdirectory. Supply all values through the service environment. Keep deployment addresses and credentials out of the repository.

Use a systemd automount over an empty, inaccessible local mountpoint. The service must run unprivileged. Require hard NFS 4.1, TCP, AUTH_SYS, nodev, nosuid and noexec. A missing mount, wrong source, nested mount or linked root must fail closed. Restrict writes to the application. Do not grant interactive clients direct write access to storage metadata or application objects.

Existing object keys and versions are retained. In guarded mode, archive registration and verification use paths relative to `media-archive/{jobId:N}/` with the immutable job ID supplied by Studio. Check any previous archive registrations before enabling this mode. Archive manifests describe names, lengths and timestamps. Use independent content digests to verify migrations.

The provider limits concurrent I/O to eight operations with a 30-second deadline per operation or read chunk and three seconds per readiness probe. Hard NFS calls can remain pending in the kernel after the caller receives an error. Slots stay reserved while work is outstanding. Check the object and version before retrying a timed-out write. Storage readiness should fail when unavailable. Keep non-storage functions running and avoid restart loops based on dependency readiness alone.

### SharePoint

```json
"Storage": {
  "Provider": "SharePoint",
  "SharePoint": {
    "TenantId": "<tenant-id>",
    "ClientId": "<app-registration-client-id>",
    "ClientSecretName": "storage/sharepoint/client-secret",
    "HostName": "tenant.sharepoint.com",
    "SitePath": "sites/Bryans",
    "DriveName": "Documents",
    "RootFolder": "Aegis/Studio"
  }
}
```

Store the client secret through Common.Secrets using the configured `ClientSecretName`. Do not put the secret in appsettings.

`DriveId` may be used instead of `DriveName`.

## Switching targets

Changing `Storage:Provider` changes where new reads and writes are resolved after restart. It does **not** silently copy existing content between targets. Migrate the existing Common.Storage keys before switching a production instance. This deliberate behavior prevents partial fallback between two authoritative stores.

Feature code must not construct `LocalFileStorage`, `NetworkFolderStorage` or `SharePointFileStorage` directly. It receives `IFileStorage` from dependency injection.

## Logical layout

Studio preserves provider-neutral logical areas:

- `Storage/attachments`
- `Storage/attachments/messages`
- `Storage/galleries`
- `VersionStore`

The same logical keys are used regardless of selected provider.

## Health

The Studio readiness check calls `IFileStorage.CheckHealthAsync` against the selected target. SharePoint health therefore proves Graph authentication plus write/read/delete access to the configured document library rather than checking a local folder.

### Azure Blob

```json
"Storage": {
  "Provider": "AzureBlob",
  "AzureBlob": {
    "ConnectionStringSecretName": "storage/azureblob/connection-string",
    "ContainerName": "aegis-studio",
    "RootFolder": "Aegis/Studio"
  }
}
```

The connection string is resolved through Common.Secrets. The same logical storage keys are used as the other targets.

### S3-compatible object storage

```json
"Storage": {
  "Provider": "S3",
  "S3": {
    "Endpoint": "https://truenas.example.internal:9000",
    "Region": "us-east-1",
    "Bucket": "aegis-studio",
    "AccessKeyIdSecretName": "storage/s3/access-key-id",
    "SecretAccessKeySecretName": "storage/s3/secret-access-key",
    "RootFolder": "Aegis/Studio",
    "ForcePathStyle": true,
    "RequireHttps": true
  }
}
```

Both S3 credentials are resolved through Common.Secrets. The endpoint is deployment configuration: TrueNAS is the initial target, but Studio does not depend on TrueNAS or AWS APIs directly.

For a local S3-compatible endpoint that intentionally uses HTTP, set `RequireHttps` to `false`. Production deployments should prefer HTTPS.
