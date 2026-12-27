using System.Security.Claims;
using System.Text.Json;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Workflow;
using Microsoft.AspNetCore.Authorization;
using Npgsql;

namespace Aegis.Studio.Web.Intake;

internal sealed class WebsiteImportRejectedException : InvalidOperationException;

internal static class WebsiteImportDisposition
{
    internal static void Lock(NpgsqlConnection db, NpgsqlTransaction tx, string source, Guid id) =>
        WorkflowStore.Sql(db, tx, "select pg_advisory_xact_lock(hashtextextended($1,0))", $"website-intake:{source}:{id}");

    internal static bool Exists(NpgsqlConnection db, NpgsqlTransaction? tx, string source, Guid id) =>
        WorkflowStore.Scalar(db, tx, "select exists(select 1 from studio_website_import_rejections where source=$1 and external_id=$2)", source, id) is true;

    internal static void RecordFailure(NpgsqlConnection db, string source, Guid id, long revision, string error, string payload)
    {
        using var tx = db.BeginTransaction();
        Lock(db, tx, source, id);
        if (!Exists(db, tx, source, id))
            WorkflowStore.Sql(db, tx, """
                insert into studio_website_import_errors(source,external_id,revision,error_type,payload)
                values($1,$2,$3,$4,$5::jsonb)
                on conflict(source,external_id) do update set revision=$3,error_type=$4,payload=$5::jsonb,updated_at_utc=now()
                """, source, id, revision, error, payload);
        tx.Commit();
    }

    internal static IResult Reject(StudioDatabase database, string source, Guid id, string actor, string reason)
    {
        using var db = database.OpenConnection();
        using var tx = db.BeginTransaction();
        Lock(db, tx, source, id);
        if (WorkflowStore.Scalar(db, tx, """
            select exists(select 1 from studio_website_imports where source=$1 and external_id=$2)
            """, source, id) is true)
            return Results.Conflict(new { error = "This event has a committed Studio record. Manage it through the existing record workflow." });
        if (Exists(db, tx, source, id))
            return Results.NoContent();

        using var insert = WorkflowStore.Command(db, tx, """
            insert into studio_website_import_rejections
                (source,external_id,observed_revision,event_type,previous_failure,actor,reason,correlation_id)
            select source,external_id,revision,payload->>'kind',error_type,$3,$4,$5
            from studio_website_import_errors
            where source=$1 and external_id=$2 and payload->>'kind' in ('Booking','Inquiry')
            """, source, id, actor, reason, Guid.NewGuid());
        if (insert.ExecuteNonQuery() == 0)
            return Results.NotFound(new { error = "No eligible failed website import was found for the configured PublicSite." });
        WorkflowStore.Sql(db, tx, "delete from studio_website_import_errors where source=$1 and external_id=$2", source, id);
        tx.Commit();
        return Results.NoContent();
    }

    internal static async Task SyncAsync(NpgsqlConnection db, PublicSiteClient site, string source,
        ILogger logger, CancellationToken token)
    {
        var pending = new List<(Guid Id, long Revision, Guid Correlation)>();
        using (var command = WorkflowStore.Command(db, null, """
            select external_id,observed_revision,correlation_id from studio_website_import_rejections
            where source=$1 and synced_at is null order by last_sync_attempt nulls first,rejected_at limit 25
            """, source))
        using (var rows = command.ExecuteReader())
            while (rows.Read()) pending.Add((rows.GetGuid(0), rows.GetInt64(1), rows.GetGuid(2)));

        using var budget = CancellationTokenSource.CreateLinkedTokenSource(token);
        budget.CancelAfter(TimeSpan.FromSeconds(10));
        foreach (var entry in pending)
        {
            token.ThrowIfCancellationRequested();
            if (budget.IsCancellationRequested) break;
            WorkflowStore.Sql(db, null, """
                update studio_website_import_rejections set last_sync_attempt=now()
                where source=$1 and external_id=$2
                """, source, entry.Id);
            try
            {
                var response = await site.PostJson($"/api/v1/intakes/{entry.Id:D}/import-rejection",
                    new { revision = entry.Revision, correlationId = entry.Correlation }, budget.Token);
                if (response.ValueKind != JsonValueKind.Object ||
                    !response.TryGetProperty("id", out var id) || id.ValueKind != JsonValueKind.String ||
                    !id.TryGetGuid(out var returnedId) || returnedId != entry.Id ||
                    !response.TryGetProperty("correlationId", out var correlation) || correlation.ValueKind != JsonValueKind.String ||
                    !correlation.TryGetGuid(out var returnedCorrelation) || returnedCorrelation != entry.Correlation ||
                    WebsiteIntakeStore.Text(response, "disposition") != "PermanentlyRejected")
                {
                    logger.LogWarning("PublicSite did not confirm the website import rejection. EventId={EventId}", entry.Id);
                    continue;
                }
                WorkflowStore.Sql(db, null, """
                    update studio_website_import_rejections set synced_at=now()
                    where source=$1 and external_id=$2
                    """, source, entry.Id);
            }
            catch (JsonException)
            {
                logger.LogWarning("PublicSite returned an unreadable website import rejection. EventId={EventId}", entry.Id);
            }
            catch (HttpRequestException error)
            {
                logger.LogWarning("Website import rejection synchronization pending. EventId={EventId} Status={Status}",
                    entry.Id, error.StatusCode);
            }
            catch (OperationCanceledException) when (!token.IsCancellationRequested)
            {
                logger.LogWarning("Website import rejection synchronization timed out. EventId={EventId}", entry.Id);
            }
        }
    }

    internal static void MapWebsiteImportDisposition(this WebApplication app)
    {
        var group = app.MapGroup("/api/admin/website-imports")
            .RequireAuthorization(new AuthorizeAttribute { Roles = "Administrator" });
        group.MapGet("/", (StudioDatabase database, IConfiguration configuration) =>
        {
            var source = PublicSiteSyncStatus.Source(configuration);
            if (source is null) return Results.Ok(Array.Empty<object>());
            using var db = database.OpenConnection();
            using var command = WorkflowStore.Command(db, null, """
                select external_id,revision,disposition,event_type,detail,actor,rejected_at,synced_at,correlation_id
                from (
                  select i.external_id,i.revision,'Imported' as disposition,i.payload->>'kind' as event_type,
                         null::text as detail,null::text as actor,null::timestamptz as rejected_at,
                         null::timestamptz as synced_at,null::uuid as correlation_id,1 as priority
                  from studio_website_imports i where i.source=$1 and not exists (
                    select 1 from studio_website_import_errors e where e.source=i.source and e.external_id=i.external_id)
                  union all
                  select e.external_id,e.revision,case when i.external_id is null then 'Retry pending' else 'Imported, retry pending' end,
                         e.payload->>'kind',e.error_type,null,null,null,null,0
                  from studio_website_import_errors e left join studio_website_imports i using(source,external_id) where e.source=$1
                  union all
                  select external_id,observed_revision,'Permanently rejected',event_type,reason,actor,rejected_at,synced_at,correlation_id,0
                  from studio_website_import_rejections where source=$1
                ) entries order by priority, rejected_at desc nulls last, external_id limit 200
                """, source);
            using var rows = command.ExecuteReader();
            var result = new List<object>();
            while (rows.Read())
                result.Add(new {
                    eventId = rows.GetGuid(0), revision = rows.GetInt64(1), disposition = rows.GetString(2),
                    eventType = rows.IsDBNull(3) ? null : rows.GetString(3),
                    detail = rows.IsDBNull(4) ? null : rows.GetString(4),
                    actor = rows.IsDBNull(5) ? null : rows.GetString(5),
                    rejectedAt = rows.IsDBNull(6) ? (DateTime?)null : rows.GetDateTime(6),
                    syncedAt = rows.IsDBNull(7) ? (DateTime?)null : rows.GetDateTime(7),
                    correlationId = rows.IsDBNull(8) ? (Guid?)null : rows.GetGuid(8)
                });
            return Results.Ok(result);
        });
        group.MapPost("/{id:guid}/reject", (Guid id, RejectionRequest request, ClaimsPrincipal user,
            StudioDatabase database, IConfiguration configuration) =>
        {
            var reason = request.Reason?.Trim();
            if (!request.Confirmed || string.IsNullOrEmpty(reason) || reason.Length > 1000)
                return Results.BadRequest(new { error = "Confirm permanent rejection and provide a reason of 1 to 1000 characters." });
            var source = PublicSiteSyncStatus.Source(configuration);
            var actor = WorkflowStore.Name(user);
            if (string.IsNullOrWhiteSpace(actor)) return Results.Forbid();
            if (source is null) return Results.Conflict(new { error = "Configure the PublicSite origin first." });
            return Reject(database, source, id, actor, reason);
        });
    }

    private sealed record RejectionRequest(bool Confirmed, string? Reason);
}
