using System.Text.Json;
using Aegis.Studio.Web.Intake;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Workflow;

namespace Aegis.Studio.Web.PublicApi;

internal static class StudioPublicationEndpoints
{
    internal static void MapStudioPublications(this WebApplication app)
    {
        var db = app.Services.GetRequiredService<StudioDatabase>();
        new PublicV1Store(db).EnsureSchema();
        app.MapGet("/api/operations-management/webhooks", (System.Security.Claims.ClaimsPrincipal user, WorkflowStore workflow) =>
        {
            if(!workflow.IsOperations(user))return Results.Forbid();
            using var c=db.OpenConnection();
            return Results.Ok(JsonSerializer.Deserialize<JsonElement>((string)WorkflowStore.Scalar(c,null,"""
                select coalesce(jsonb_agg(to_jsonb(x)),'[]'::jsonb)::text from (
                  select e.id,e.event_type,d.destination_key,d.attempts,d.delivered_at_utc,d.next_attempt_utc,d.last_error,
                    case when e.event_type like 'booking.%' then r.job_id else e.resource_id end as job_id
                  from studio_public_webhook_events e join studio_public_webhook_deliveries d on d.event_id=e.id
                  left join studio_frontdesk_requests r on r.id=e.resource_id
                  order by e.occurred_at_utc desc limit 100) x
                """)!));
        }).RequireAuthorization();
        app.MapGallerySelectionReview(db);
    }
}
