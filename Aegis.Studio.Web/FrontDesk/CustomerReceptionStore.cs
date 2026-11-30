using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Production;
using Aegis.Studio.Web.WorkDay;
using Npgsql;
using static Aegis.Studio.Web.Production.CommercialTemplateStore;

namespace Aegis.Studio.Web.FrontDesk;

public sealed record ReceptionCommand(Guid OperationId, DateOnly BusinessDate, string Action);

public sealed record CustomerReception(
    Guid JobId, DateOnly BusinessDate, string Stage, DateTimeOffset? ArrivedAtUtc, DateTimeOffset? HandoverAtUtc,
    DateTimeOffset? StartedAtUtc, DateTimeOffset? FinishedAtUtc, DateTimeOffset? DepartedAtUtc,
    long SessionCount, long CompletedSessions, long Photographers, bool CanRecord, bool CanStart, bool CanComplete,
    IReadOnlyList<string> HandoverTo);

public sealed class CustomerReceptionStore(StudioDatabase database, WorkDayStore workDay)
{
    internal const string Schema = """
        create table if not exists studio_frontdesk_reception_events (
            operation_id uuid primary key,
            job_id uuid not null references studio_jobs(id) on delete cascade,
            business_date date not null,
            kind text not null check(kind in ('Arrive','Handover','Start','Complete','Depart')),
            actor text not null,
            occurred_at_utc timestamptz not null,
            handover_to text[],
            unique(job_id,business_date,kind));
        create index if not exists ix_frontdesk_reception_day on studio_frontdesk_reception_events(business_date,job_id);
        """;

    internal static DateOnly BusinessDate(DateTimeOffset time) =>
        DateOnly.FromDateTime(time.ToOffset(TimeSpan.FromHours(-5)).DateTime);

    private static DateTimeOffset DayStart(DateOnly date) => new(date.ToDateTime(new TimeOnly(5,0)), TimeSpan.Zero);

    public IReadOnlyList<CustomerReception> ReadDay(DateOnly date, bool canRecord)
    {
        using var c = database.OpenConnection();
        return ReadDay(c, null, date, canRecord, null);
    }

    public CustomerReception Record(Guid job, ReceptionCommand request, string actor)
    {
        if (request.OperationId == Guid.Empty || request.BusinessDate == default ||
            request.Action is not ("Arrive" or "Handover" or "Start" or "Complete" or "Depart"))
            throw new ArgumentException("Choose an appointment date and a valid reception action.");
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        using (var q = Command(c, tx, "select pg_advisory_xact_lock(hashtextextended($1,0))", "Reception:" + request.OperationId))
            q.ExecuteNonQuery();

        using var jobLock = Command(c, tx, "select status from studio_jobs where id=$1 for update", job);
        var jobStatus = jobLock.ExecuteScalar() as string ?? throw new KeyNotFoundException("Job was not found.");
        using (var previous = Command(c, tx, """
            select job_id,business_date,kind,actor from studio_frontdesk_reception_events where operation_id=$1
            """, request.OperationId))
        using (var reader = previous.ExecuteReader())
        {
            if (reader.Read())
            {
                if (reader.GetGuid(0) != job || reader.GetFieldValue<DateOnly>(1) != request.BusinessDate ||
                    reader.GetString(2) != request.Action || !reader.GetString(3).Equals(actor, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("This operation ID was already used for a different reception action.");
                reader.Close();
                return GetVisit(c, tx, job, request.BusinessDate);
            }
        }

        var visit = GetVisit(c, tx, job, request.BusinessDate);
        if ((request.Action, visit.Stage) is ("Arrive", "Expected") or ("Handover", "Arrived") &&
            jobStatus is not ("Scheduled" or "Photography In Progress"))
            throw new InvalidOperationException("Reception check-in and handover require a booked appointment.");

        var occurred = Timestamp(c, tx);
        var priorTime = request.Action switch
        {
            "Handover" => visit.ArrivedAtUtc,
            "Start" => visit.StartedAtUtc ?? visit.HandoverAtUtc,
            "Complete" => visit.StartedAtUtc,
            "Depart" => visit.FinishedAtUtc,
            _ => null
        };
        if (priorTime > occurred)
            throw new InvalidOperationException("A preceding event has a later timestamp. Verify the appointment history before continuing.");
        string[]? handoverTo = null;
        switch (request.Action)
        {
            case "Arrive" when visit.Stage == "Expected":
                break;
            case "Handover" when visit.Stage == "Arrived" && visit.Photographers > 0:
                handoverTo = ReadCrew(c, tx, job, request.BusinessDate)
                    .Select(person => person.Photographer).Distinct().Order().ToArray();
                break;
            case "Start" when visit.Stage is "With Photographer" or "Photography In Progress" && visit.CanStart:
                RecordPhotography(c, tx, job, request.BusinessDate, WorkDayOperationKind.StartSession, occurred, actor);
                break;
            case "Complete" when visit.Stage == "Photography In Progress" && visit.CanComplete:
                RecordPhotography(c, tx, job, request.BusinessDate, WorkDayOperationKind.CompleteSession, occurred, actor);
                break;
            case "Depart" when visit.Stage == "Ready to Leave":
                break;
            default:
                throw new InvalidOperationException(request.Action == "Handover" && visit.Stage == "Arrived"
                    ? "Assign a photographer before recording handover."
                    : $"This reception action is unavailable while the appointment is {visit.Stage}. Refresh and review the current stage.");
        }

        Execute(c, tx, """
            insert into studio_frontdesk_reception_events(operation_id,job_id,business_date,kind,actor,occurred_at_utc,handover_to)
            values($1,$2,$3,$4,$5,$6,$7)
            """, request.OperationId, job, request.BusinessDate, request.Action, actor, occurred, handoverTo);
        Execute(c, tx, """
            insert into studio_operational_audit(id,job_id,activity_id,action,user_name,detail,created_at_utc)
            values($1,$2,null,$3,$4,$5,$6)
            """, request.OperationId, job, AuditAction(request.Action), actor,
            handoverTo is null ? $"{request.BusinessDate:yyyy-MM-dd} reception: {request.Action}."
                : $"{request.BusinessDate:yyyy-MM-dd} reception handover to {string.Join(", ", handoverTo)}.", occurred);
        var result = GetVisit(c, tx, job, request.BusinessDate);
        tx.Commit();
        return result;
    }

    private static DateTimeOffset Timestamp(NpgsqlConnection c, NpgsqlTransaction tx)
    {
        using var q = Command(c, tx, "select clock_timestamp()");
        using var r = q.ExecuteReader();
        r.Read();
        return r.GetFieldValue<DateTimeOffset>(0);
    }

    private static string AuditAction(string action) => action switch
    {
        "Arrive" => "FrontDeskCheckIn",
        "Handover" => "FrontDeskHandover",
        "Start" => "FrontDeskPhotographyStarted",
        "Complete" => "FrontDeskPhotographyCompleted",
        _ => "FrontDeskDeparture"
    };

    private static CustomerReception GetVisit(NpgsqlConnection c, NpgsqlTransaction tx, Guid job, DateOnly date) =>
        ReadDay(c, tx, date, true, job).SingleOrDefault() ??
            throw new InvalidOperationException("This Job has no active appointment on the selected date.");

    private static IReadOnlyList<(Guid Assignment, string Photographer, string Status, long Version)> ReadCrew(
        NpgsqlConnection c, NpgsqlTransaction tx, Guid job, DateOnly date)
    {
        var start = DayStart(date);
        using var q = Command(c, tx, """
            select distinct e.id,lower(p.user_name),coalesce(ps.status,'Assigned'),coalesce(ps.version,0)
            from studio_shoot_sessions s
            join studio_schedule_entries e on e.id=s.schedule_entry_id and e.status<>'Cancelled'
            join studio_schedule_entry_resources er on er.entry_id=e.id
            join studio_photographers p on p.schedule_resource_id=er.resource_id and p.is_active
            left join studio_workday_photographer_state ps on ps.assignment_id=e.id and ps.user_name=lower(p.user_name)
            where s.job_id=$1 and s.call_time_utc >= $2 and s.call_time_utc < $3
              and s.status<>'Cancelled' and s.checked_out_at_utc is null
            order by e.id,lower(p.user_name)
            """, job, start, start.AddDays(1));
        List<(Guid Assignment, string Photographer, string Status, long Version)> crew = [];
        using (var reader = q.ExecuteReader())
            while (reader.Read()) crew.Add((reader.GetGuid(0), reader.GetString(1), reader.GetString(2), reader.GetInt64(3)));
        return crew;
    }

    private void RecordPhotography(NpgsqlConnection c, NpgsqlTransaction tx, Guid job, DateOnly date,
        WorkDayOperationKind kind, DateTimeOffset occurred, string actor)
    {
        foreach (var person in ReadCrew(c, tx, job, date))
        {
            if (person.Status == "Completed" || (kind == WorkDayOperationKind.StartSession && person.Status == "InProgress"))
                continue;
            var operation = new WorkDayOperationRequest(Guid.NewGuid(), kind, person.Assignment, occurred,
                "Studio Front Desk", null, null, null, person.Version);
            var result = workDay.RecordFrontDeskPhotography(c, tx, person.Photographer, operation, actor);
            if (result.State != WorkDayOperationState.Acknowledged)
                throw new InvalidOperationException(result.Message ?? "The photography assignment changed. Refresh reception.");
        }
        JobShootLifecycle.Advance(c, tx, job, actor);
    }

    private static IReadOnlyList<CustomerReception> ReadDay(NpgsqlConnection c, NpgsqlTransaction? tx, DateOnly date,
        bool canRecord, Guid? job)
    {
        var start = DayStart(date);
        using var q = Command(c, tx, """
            with shoots as (
                select s.job_id,s.schedule_entry_id,s.checked_in_at_utc,s.checked_out_at_utc
                from studio_shoot_sessions s join studio_schedule_entries e on e.id=s.schedule_entry_id and e.status<>'Cancelled'
                where s.call_time_utc >= $2 and s.call_time_utc < $3 and s.status<>'Cancelled'
                  and ($4::uuid is null or s.job_id=$4)
            ), crew as (
                select s.job_id,s.schedule_entry_id,coalesce(ps.status,'Assigned') as status
                from shoots s
                join studio_schedule_entry_resources er on er.entry_id=s.schedule_entry_id
                join studio_photographers p on p.schedule_resource_id=er.resource_id and p.is_active
                left join studio_workday_photographer_state ps
                    on ps.assignment_id=s.schedule_entry_id and ps.user_name=lower(p.user_name)
                where s.checked_out_at_utc is null
            ), progress as (
                select job_id,count(*) as sessions,count(checked_out_at_utc) as completed,
                    min(checked_in_at_utc) as started_at,max(checked_out_at_utc) as finished_at
                from shoots group by job_id
            ), photographers as (
                select job_id,count(*) as total,
                    count(*) filter(where status in ('Assigned','Accepted','Confirmed','Delayed','Arrived')) as unstarted,
                    count(*) filter(where status in ('InProgress','Completed')) as started,
                    count(distinct schedule_entry_id) as assignments
                from crew group by job_id
            ), reception as (
                select job_id,min(occurred_at_utc) filter(where kind='Arrive') as arrived_at,
                    min(occurred_at_utc) filter(where kind='Handover') as handover_at,
                    min(occurred_at_utc) filter(where kind='Depart') as departed_at
                from studio_frontdesk_reception_events where business_date=$1 and ($4::uuid is null or job_id=$4)
                group by job_id
            ), legacy as (
                select a.job_id,min(a.created_at_utc) as arrived_at
                from studio_operational_audit a
                where a.action='FrontDeskCheckIn' and a.created_at_utc >= $2 and a.created_at_utc < $3
                  and ($4::uuid is null or a.job_id=$4)
                  and not exists(select 1 from studio_frontdesk_reception_events r where r.operation_id=a.id)
                group by a.job_id
            )
            select j.id,j.status,coalesce(r.arrived_at,l.arrived_at),r.handover_at,s.started_at,
                   case when s.sessions=s.completed then s.finished_at end,r.departed_at,
                   coalesce(s.sessions,0),coalesce(s.completed,0),coalesce(p.total,0),
                   coalesce(p.unstarted>0 and p.unstarted+p.started=p.total and p.assignments=s.sessions-s.completed,false),
                   coalesce(p.total>0 and p.started=p.total and p.assignments=s.sessions-s.completed,false),
                   (select handover_to from studio_frontdesk_reception_events
                    where job_id=j.id and business_date=$1 and kind='Handover')
            from studio_jobs j
            left join progress s on s.job_id=j.id
            left join photographers p on p.job_id=j.id
            left join reception r on r.job_id=j.id
            left join legacy l on l.job_id=j.id
            where ($4::uuid is null or j.id=$4) and j.status not in ('Cancelled','Archived')
              and (s.job_id is not null or r.job_id is not null or l.job_id is not null
                or (j.event_date=$1 and j.status in ('Scheduled','Photography In Progress')))
            order by j.id
            """, date, start, start.AddDays(1), job);
        using var reader = q.ExecuteReader();
        List<CustomerReception> result = [];
        while (reader.Read())
        {
            var arrived = ReadDate(reader, 2);
            var handover = ReadDate(reader, 3);
            var started = ReadDate(reader, 4);
            var finished = ReadDate(reader, 5);
            var departed = ReadDate(reader, 6);
            var stage = Stage(arrived, handover, started, finished, departed);
            var status = reader.GetString(1);
            bool activePhotography = status is "Scheduled" or "Photography In Progress" or "Awaiting Upload";
            bool editable = canRecord && stage != "Departed" && (stage == "Ready to Leave" || activePhotography);
            result.Add(new(reader.GetGuid(0), date, stage, arrived, handover, started, finished, departed,
                reader.GetInt64(7), reader.GetInt64(8), reader.GetInt64(9), editable,
                canRecord && activePhotography && reader.GetBoolean(10),
                canRecord && activePhotography && reader.GetBoolean(11),
                reader.IsDBNull(12) ? [] : reader.GetFieldValue<string[]>(12)));
        }
        return result;
    }

    private static DateTimeOffset? ReadDate(NpgsqlDataReader reader, int ordinal) =>
        reader.IsDBNull(ordinal) ? null : reader.GetFieldValue<DateTimeOffset>(ordinal);

    private static string Stage(DateTimeOffset? arrived, DateTimeOffset? handover, DateTimeOffset? started,
        DateTimeOffset? finished, DateTimeOffset? departed) => departed.HasValue ? "Departed"
        : finished.HasValue ? "Ready to Leave"
        : started.HasValue ? "Photography In Progress"
        : handover.HasValue ? "With Photographer"
        : arrived.HasValue ? "Arrived" : "Expected";
}
