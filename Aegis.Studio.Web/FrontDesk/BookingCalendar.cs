using System.Security.Claims;
using Aegis.Studio.Domain.Bookings;
using Aegis.Studio.Web.Crm;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Npgsql;

namespace Aegis.Studio.Web.FrontDesk;

internal sealed record BookingCalendarPin(Guid Id, Guid? JobId, DateOnly Date, string Title, string Client,
    string? Location, string? Reference, DateTimeOffset? StartsAtUtc, DateTimeOffset? EndsAtUtc, bool Confirmed);

internal static class BookingCalendar
{
    private const string TimeZone = "America/Jamaica";
    private static readonly string[] Inactive = ["Cancelled", "Canceled", "Completed", "Closed", "Archived", "Declined", "Expired"];

    internal static IResult Read(DateOnly from, DateOnly to, ClaimsPrincipal user, StudioDatabase database, JobAccessService access)
    {
        var scope = new CrmAccess(database, user);
        if (!scope.Has(StudioPermissions.ViewAllJobs)) return Results.Forbid();
        if (to <= from || to.DayNumber - from.DayNumber > 42)
            return Results.BadRequest(new { message = "Choose a calendar range of at most six weeks." });

        Guid[] jobs = scope.IsAdministrator ? [] : access.GetPermissionMap(user)
            .Where(entry => entry.Value.AccessJob && entry.Value.ViewJob).Select(entry => entry.Key).ToArray();
        return Results.Ok(new { TimeZone, Bookings = ReadRange(database, from, to, scope.IsAdministrator, scope.Workspaces, jobs) });
    }

    internal static IReadOnlyList<BookingCalendarPin> ReadRange(StudioDatabase database, DateOnly from, DateOnly to,
        bool administrator, Guid[] workspaces, Guid[] jobs)
    {
        using var connection = database.OpenConnection();
        using var query = new NpgsqlCommand("""
            with booking_records as (
                select r.id, r.job_id, r.payload->>'title' as title, r.payload->>'clientName' as client,
                       r.payload->>'location' as location, v.intake_reference as reference,
                       (r.payload->>'eventDate')::date as event_date,
                       (r.payload->>'startsAtUtc')::timestamptz as starts_at,
                       (r.payload->>'endsAtUtc')::timestamptz as ends_at,
                       r.status = 'Confirmed' as confirmed, false as legacy
                from studio_frontdesk_requests r
                left join studio_jobs j on j.id = r.job_id
                left join studio_conversations v on v.id = coalesce(j.conversation_id, (r.payload->>'conversationId')::uuid)
                where ($4 or r.workspace_id = any($5) and (r.job_id is null or r.job_id = any($6)))
                  and not (r.status = any($7)) and not (coalesce(j.status, '') = any($7))
                union all
                select b.id, b.job_id, b.session_type, b.client_name, b.location, coalesce(v.intake_reference, b.id::text),
                       null::date, b.starts_at_utc, b.ends_at_utc, b.status = $8, true
                from studio_bookings b
                left join studio_jobs j on j.id = b.job_id
                left join studio_conversations v on v.id = j.conversation_id
                where ($4 or b.workspace_id = any($5) and (b.job_id is null or b.job_id = any($6)))
                  and b.status = any($9) and not (coalesce(j.status, '') = any($7))
                  and not exists (select 1 from studio_frontdesk_requests r where r.job_id = b.job_id)
            ), pins as (
                select coalesce(s.id, b.id) as id, b.job_id, b.title, b.client,
                       coalesce(s.location, b.location) as location, b.reference,
                       coalesce(s.starts_at_utc, b.starts_at) as starts_at,
                       coalesce(s.ends_at_utc, b.ends_at) as ends_at, b.event_date, b.confirmed
                from booking_records b
                left join studio_schedule_entries s
                  on s.job_id = b.job_id and (case when b.legacy then s.booking_id = b.id else s.booking_id is null end)
                where s.id is null or not (s.status = any($7))
                union all
                select s.id, j.id, s.title, j.client_name, s.location, v.intake_reference,
                       s.starts_at_utc, s.ends_at_utc, null::date, s.status not in ('Requested', 'Pending', 'PendingConfirmation', 'Tentative')
                from studio_schedule_entries s
                join studio_jobs j on j.id = s.job_id
                join studio_conversations v on v.id = j.conversation_id
                where ($4 or j.id = any($6)) and s.booking_id is null
                  and not (s.status = any($7)) and not (j.status = any($7))
                  and s.starts_at_utc >= ($1::date::timestamp at time zone $3) and s.starts_at_utc < ($2::date::timestamp at time zone $3)
                  and not exists (select 1 from studio_frontdesk_requests r where r.job_id = j.id)
                  and not exists (select 1 from studio_bookings b where b.job_id = j.id)
            ), dated as (
                select *, coalesce((starts_at at time zone $3)::date, event_date) as day from pins
            )
            select id,job_id,day,title,client,location,reference,starts_at,ends_at,confirmed
            from dated where day >= $1 and day < $2
            order by day, starts_at nulls last, title, id
            """, connection);
        query.Parameters.AddWithValue(from);
        query.Parameters.AddWithValue(to);
        query.Parameters.AddWithValue(TimeZone);
        query.Parameters.AddWithValue(administrator);
        query.Parameters.AddWithValue(workspaces);
        query.Parameters.AddWithValue(jobs);
        query.Parameters.AddWithValue(Inactive);
        query.Parameters.AddWithValue((int)BookingStatus.Confirmed);
        query.Parameters.AddWithValue(new[] { (int)BookingStatus.Requested, (int)BookingStatus.PendingConfirmation, (int)BookingStatus.Confirmed });

        using var rows = query.ExecuteReader();
        var result = new List<BookingCalendarPin>();
        while (rows.Read())
            result.Add(new(rows.GetGuid(0), rows.IsDBNull(1) ? null : rows.GetGuid(1), rows.GetFieldValue<DateOnly>(2),
                rows.GetString(3), rows.GetString(4), OptionalText(5), OptionalText(6), OptionalTime(7), OptionalTime(8), rows.GetBoolean(9)));
        return result;

        string? OptionalText(int column) => rows.IsDBNull(column) ? null : rows.GetString(column);
        DateTimeOffset? OptionalTime(int column) => rows.IsDBNull(column) ? null : rows.GetFieldValue<DateTimeOffset>(column);
    }
}
