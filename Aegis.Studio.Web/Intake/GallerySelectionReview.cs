using System.Security.Claims;
using System.Text;
using System.Text.Json;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.PublicApi;
using Aegis.Studio.Web.Workflow;

namespace Aegis.Studio.Web.Intake;

internal sealed record GallerySelectionPhoto(Guid VersionId, string PhotoReference, string? FileName, string Note,
    bool IsCurrent = false, string? ThumbnailUrl = null);

internal sealed record GallerySelectionRevision(Guid Reference, Guid PublicationId, string ListName, int Revision,
    Guid? ClientId, string? ClientName, DateTimeOffset SubmittedAt, IReadOnlyList<GallerySelectionPhoto> Items)
{
    public IReadOnlyList<Guid> VersionIds => Items.Select(item => item.VersionId).ToArray();
}

internal sealed class GallerySelectionReview(StudioDatabase database)
{
    internal static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    internal IReadOnlyList<GallerySelectionRevision> Read(Guid job, Guid? reference = null)
    {
        using var connection = database.OpenConnection();
        using var transaction = connection.BeginTransaction(System.Data.IsolationLevel.RepeatableRead);
        var snapshots = new List<Snapshot>();
        using (var command = WorkflowStore.Command(connection, transaction, """
            with history as (
              select s.external_id as reference,s.publication_id,s.client_id,s.payload,s.snapshot_items,s.source
              from studio_website_gallery_selections s join studio_gallery_exports e on e.publication_id=s.publication_id
              where e.job_id=$1
              union all
              select s.id,s.publication_id,j.client_id,s.response,null,''
              from studio_public_v1_selection_submissions s
              join studio_workflow_publications p on p.id=s.publication_id
              join studio_jobs j on j.id=p.job_id where p.job_id=$1
            ), numbered as (
              select h.*,row_number() over (
                partition by source,publication_id,client_id,coalesce(payload->>'listId',publication_id::text)
                order by (payload->>'submittedAt')::timestamptz,reference) as calculated_revision
              from history h
            )
            select n.reference,n.publication_id,n.client_id,c.display_name,n.payload::text,n.snapshot_items::text,n.calculated_revision,n.source<>''
            from numbered n left join studio_clients c on c.id=n.client_id
            where ($2::uuid is null or n.reference=$2)
            order by (n.payload->>'submittedAt')::timestamptz desc,n.reference
            """, job, reference))
        using (var rows = command.ExecuteReader())
            while (rows.Read())
            {
                var payload = JsonSerializer.Deserialize<JsonElement>(rows.GetString(4));
                var versions = payload.GetProperty("versionIds").EnumerateArray().Select(item => item.GetGuid()).ToArray();
                var frozen = rows.IsDBNull(5) ? null : JsonSerializer.Deserialize<GallerySelectionPhoto[]>(rows.GetString(5), Json);
                snapshots.Add(new(rows.GetGuid(0), rows.GetGuid(1), rows.IsDBNull(2) ? null : rows.GetGuid(2),
                    rows.IsDBNull(3) ? null : rows.GetString(3),
                    payload.TryGetProperty("listName", out var name) ? name.GetString()! : "Favourites",
                    payload.TryGetProperty("revision", out var revision) ? revision.GetInt32() : checked((int)rows.GetInt64(6)),
                    payload.GetProperty("submittedAt").GetDateTimeOffset(), versions, frozen, rows.GetBoolean(7)));
            }
        if (snapshots.Count == 0) return [];

        var currentGallery = new HashSet<Guid>();
        var currentClient = WorkflowStore.Scalar(connection, transaction, "select client_id from studio_jobs where id=$1", job) as Guid?;
        Guid? liveReferenceClient = null;
        try
        {
            var publication = PublicV1Store.Publication(connection, transaction, job);
            var manifest = (string)WorkflowStore.Scalar(connection, transaction, """
                select s.manifest::text from studio_workflow_publications p
                join studio_workflow_submissions s on s.id=p.submission_id where p.id=$1
                """, publication)!;
            currentGallery.UnionWith(JsonSerializer.Deserialize<JsonElement>(manifest).EnumerateArray()
                .Select(item => item.GetProperty("versionId").GetGuid()));
            liveReferenceClient = WorkflowStore.Scalar(connection, transaction, """
                select client_id from studio_gallery_exports where publication_id=$1 and state='Published'
                """, publication) as Guid?;
        }
        catch (PublicApiException error) when (error.Code == "gallery_unavailable")
        {
            // Keep historical selections readable without a current gallery.
        }

        var versionsById = new Dictionary<Guid, (string Asset, string FileName, bool Latest)>();
        using (var command = WorkflowStore.Command(connection, transaction, """
            select v.id,v.asset_key,v.file_name,not exists (
              select 1 from studio_asset_versions newer where newer.job_id=v.job_id and newer.asset_key=v.asset_key
              and newer.version_number>v.version_number)
            from studio_asset_versions v where v.job_id=$1 and v.id=any($2)
            """, job, snapshots.SelectMany(snapshot => snapshot.Versions).Distinct().ToArray()))
        using (var rows = command.ExecuteReader())
            while (rows.Read()) versionsById.Add(rows.GetGuid(0), (rows.GetString(1), rows.GetString(2), rows.GetBoolean(3)));

        return snapshots.Select(snapshot =>
        {
            var frozen = snapshot.Frozen?.ToDictionary(item => item.VersionId);
            var items = snapshot.Versions.Select(version =>
            {
                var exists = versionsById.TryGetValue(version, out var asset);
                var photo = frozen?.GetValueOrDefault(version) ?? new(version, asset.Asset ?? version.ToString("D"), asset.FileName, "");
                return photo with
                {
                    IsCurrent = exists && asset.Latest && currentGallery.Contains(version) && currentClient == snapshot.Client &&
                        (!snapshot.ReferenceSite || liveReferenceClient == snapshot.Client),
                    ThumbnailUrl = exists ? $"/api/jobs/{job:D}/versions/by-id/{version:D}/preview?size=thumbnail" : null
                };
            }).ToArray();
            return new GallerySelectionRevision(snapshot.Reference, snapshot.Publication, snapshot.Name, snapshot.Revision,
                snapshot.Client, snapshot.ClientName, snapshot.SubmittedAt, items);
        }).ToArray();
    }

    internal static string Csv(GallerySelectionRevision revision)
    {
        var csv = new StringBuilder("Filename,Note,Photo reference,Version reference\r\n");
        foreach (var photo in revision.Items)
        {
            csv.Append(CsvCell(photo.FileName)).Append(',').Append(CsvCell(photo.Note)).Append(',')
                .Append(CsvCell(photo.PhotoReference)).Append(',').Append(CsvCell(photo.VersionId.ToString("D"))).Append("\r\n");
        }
        return csv.ToString();
    }

    private static string CsvCell(string? value)
    {
        value ??= "";
        var first = value.AsSpan().TrimStart();
        if (value.StartsWith('\t') || value.StartsWith('\r') || value.StartsWith('\n') ||
            (!first.IsEmpty && first[0] is '=' or '+' or '-' or '@' or '＝' or '＋' or '－' or '＠'))
            value = "'" + value;
        return "\"" + value.Replace("\"", "\"\"") + "\"";
    }

    private sealed record Snapshot(Guid Reference, Guid Publication, Guid? Client, string? ClientName, string Name,
        int Revision, DateTimeOffset SubmittedAt, Guid[] Versions, GallerySelectionPhoto[]? Frozen, bool ReferenceSite);
}

internal static class GallerySelectionReviewEndpoints
{
    internal static void MapGallerySelectionReview(this WebApplication app, StudioDatabase db)
    {
        app.MapGet("/api/jobs/{job:guid}/client-selections", (Guid job, ClaimsPrincipal user, JobAccessService access, HttpContext context) =>
        {
            if (!access.HasPermission(user, job, "ViewJob")) return Results.Forbid();
            context.Response.Headers.CacheControl = "private, no-store";
            return Results.Ok(new GallerySelectionReview(db).Read(job));
        }).RequireAuthorization();
        app.MapGet("/api/jobs/{job:guid}/client-selections/{reference:guid}/csv",
            (Guid job, Guid reference, ClaimsPrincipal user, JobAccessService access, HttpContext context) =>
        {
            if (!access.HasPermission(user, job, "ViewJob")) return Results.Forbid();
            var submission = new GallerySelectionReview(db).Read(job, reference).FirstOrDefault();
            if (submission is null) return Results.NotFound();
            context.Response.Headers.CacheControl = "private, no-store";
            return Results.File(Encoding.UTF8.GetBytes(GallerySelectionReview.Csv(submission)),
                "text/csv; charset=utf-8", $"client-selections-{reference:D}.csv");
        }).RequireAuthorization();
    }
}
