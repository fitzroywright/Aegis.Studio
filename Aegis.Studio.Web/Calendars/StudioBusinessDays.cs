using System.Text.Json;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Pos;
using Common.Calendar;
using Npgsql;
using static Aegis.Studio.Web.Production.CommercialTemplateStore;

namespace Aegis.Studio.Web.Calendars;

public sealed record StudioBusinessDayStatus(DateOnly Date, string State, string? Message,
    DateOnly? OutstandingDate = null, string? TerminalId = null, Guid? SessionId = null,
    DateOnly? PreviousOperatingDate = null, string? PreviousOperatingState = null);

public sealed class StudioBusinessDays(StudioDatabase database)
{
    internal static DateOnly Today(NpgsqlConnection c, NpgsqlTransaction? tx)
    {
        using var q = Command(c, tx, tx is null
            ? "select (clock_timestamp() at time zone 'America/Jamaica')::date"
            : "select current_setting('studio.register_date')::date");
        return (DateOnly)q.ExecuteScalar()!;
    }

    public StudioBusinessDayStatus GetStatus(bool includeRegisterDetails)
    {
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        AccountingStore.LockRegister(c, tx);
        var status = ReadStatus(c, tx);
        if (status.State is not ("Inactive" or "ClosureRequired"))
            status = WithPreviousDay(c, tx, status);
        tx.Commit();
        return includeRegisterDetails ? status : status with { TerminalId = null, SessionId = null };
    }

    private static StudioBusinessDayStatus WithPreviousDay(NpgsqlConnection c, NpgsqlTransaction tx,
        StudioBusinessDayStatus status)
    {
        var settings = StudioCalendarStore.ReadSettings(c, tx);
        if (settings.ActivationDate is not DateOnly activation || activation > status.Date) return status;
        using var q = Command(c, tx, """
            select max(business_date) from studio_calendar_days where operating and business_date<$1
            """, status.Date);
        if (q.ExecuteScalar() is DateOnly previous)
            return status with
            {
                PreviousOperatingDate = previous,
                PreviousOperatingState = AccountingStore.ReadDailyClose(c, tx, previous)?.State ?? "ClosureRequired"
            };
        var earlier = StudioCalendarStore.ReadCalendar(c, tx, settings).GetPreviousBusinessDay(status.Date);
        return earlier is DateOnly before && before < activation
            ? status with { PreviousOperatingDate = before, PreviousOperatingState = "BeforeActivation" }
            : status;
    }

    internal static void FreezePast(NpgsqlConnection c, NpgsqlTransaction tx, DateOnly today, StudioCalendarSettings settings)
    {
        if (settings.ActivationDate is not DateOnly activation || activation >= today) return;
        using var latest = Command(c, tx, "select max(business_date) from studio_calendar_days");
        var first = latest.ExecuteScalar() is DateOnly previous ? previous.AddDays(1) : activation;
        if (first >= today) return;
        var calendar = StudioCalendarStore.ReadCalendar(c, tx, settings);
        var dates = new List<DateOnly>();
        var operating = new List<bool>();
        var snapshots = new List<string>();
        for (var date = first; date < today; date = date.AddDays(1))
        {
            dates.Add(date);
            var day = calendar.GetDay(date);
            operating.Add(day.IsBusinessDay);
            snapshots.Add(JsonSerializer.Serialize(day));
        }
        Execute(c, tx, """
            insert into studio_calendar_days(business_date,operating,payload)
            select snapshot.date,snapshot.operating,snapshot.payload::jsonb
            from unnest($1::date[],$2::boolean[],$3::text[]) as snapshot(date,operating,payload)
            on conflict do nothing
            """, dates.ToArray(), operating.ToArray(), snapshots.ToArray());
    }

    internal static void SaveClosingSnapshot(NpgsqlConnection c, NpgsqlTransaction tx, DateOnly date)
    {
        var settings = StudioCalendarStore.ReadSettings(c, tx);
        var today = Today(c, tx);
        if (settings.ActivationDate is not DateOnly activation || date < activation) return;
        FreezePast(c, tx, today, settings);
        var day = StudioCalendarStore.ReadCalendar(c, tx, settings).GetDay(date);
        Execute(c, tx, """
            insert into studio_calendar_days(business_date,operating,payload) values($1,$2,$3::jsonb)
            on conflict do nothing
            """, date, day.IsBusinessDay, JsonSerializer.Serialize(day));
    }

    internal static StudioBusinessDayStatus ReadStatus(NpgsqlConnection c, NpgsqlTransaction tx)
    {
        var today = Today(c, tx);
        using (var prior = Command(c, tx, """
            select (opened_at_utc at time zone 'America/Jamaica')::date,terminal_id,id
            from studio_register_sessions
            where closed_at_utc is null and opened_at_utc < ($1::date::timestamp at time zone 'America/Jamaica')
            order by opened_at_utc,id limit 1
            """, today))
        using (var reader = prior.ExecuteReader())
        {
            if (reader.Read())
                return new(today, "ClosureRequired", "Previous Business Day Not Closed. Close the overdue register.",
                    reader.GetFieldValue<DateOnly>(0), reader.GetString(1), reader.GetGuid(2));
        }

        var settings = StudioCalendarStore.ReadSettings(c, tx);
        if (settings.ActivationDate is not DateOnly activation || activation > today)
            return AccountingStore.ReadDailyClose(c, tx, today) is not null
                ? new(today, "Closed", "Today's Daily Close has been signed.") : new(today, "Inactive", null);
        FreezePast(c, tx, today, settings);
        var calendar = StudioCalendarStore.ReadCalendar(c, tx, settings);
        using var missed = Command(c, tx, $"""
            select min(d.business_date) from (
                select business_date from studio_calendar_days where operating
                union
                select (opened_at_utc at time zone 'America/Jamaica')::date from studio_register_sessions
            ) d where d.business_date >= $1 and d.business_date < $2
              and not exists(select 1 from studio_register_day_closes s
                left join ({AccountingStore.ActiveClose}) a using(business_date)
                where s.business_date=d.business_date and a.new_state is distinct from 'Open')
            """, activation, today);
        if (missed.ExecuteScalar() is DateOnly outstanding)
            return new(today, "ClosureRequired", "Previous Business Day Not Closed. Review and reconcile the business day.",
                outstanding);
        if (AccountingStore.ReadDailyClose(c, tx, today) is not null)
            return new(today, "Closed", "Today's Daily Close has been signed.");
        var day = calendar.GetDay(today);
        if (!day.IsBusinessDay)
            return new(today, "NonOperating", day.Reason ?? "No operating hours are scheduled for today.");
        using var active = Command(c, tx, "select exists(select 1 from studio_register_sessions where closed_at_utc is null)");
        return new(today, (bool)active.ExecuteScalar()! ? "Open" : "Pending", null);
    }

    internal static bool EnforcementActive(NpgsqlConnection c, NpgsqlTransaction? tx) =>
        StudioCalendarStore.ReadSettings(c, tx).ActivationDate is DateOnly activation && activation <= Today(c, tx);

    internal static void RequirePosting(NpgsqlConnection c, NpgsqlTransaction tx, RegisterSession session)
    {
        var status = ReadStatus(c, tx);
        if (status.State == "ClosureRequired")
            throw new InvalidOperationException($"{status.Message} Business date {status.OutstandingDate:yyyy-MM-dd}.");
        if (status.State != "NonOperating") return;
        using var q = Command(c, tx, """
            select exists(select 1 from studio_calendar_audit
                where operation='NonOperatingOverride' and terminal_id=$1 and business_date=$2)
            """, session.TerminalId, status.Date);
        if (!(bool)q.ExecuteScalar()!)
            throw new InvalidOperationException("Non-Operating Day. A manager must authorize register operations for this date.");
    }

    internal static void RequireOpening(NpgsqlConnection c, NpgsqlTransaction tx, string terminal,
        string actor, string? overrideReason, bool mayOverride)
    {
        var status = ReadStatus(c, tx);
        if (status.State == "ClosureRequired")
            throw new InvalidOperationException($"{status.Message} Business date {status.OutstandingDate:yyyy-MM-dd}.");
        if (status.State != "NonOperating") return;
        if (!mayOverride) throw new InvalidOperationException("Non-Operating Day. Ask a manager to open the register with a reason.");
        if (string.IsNullOrWhiteSpace(overrideReason) || overrideReason.Length > 500)
            throw new ArgumentException("Enter a reason of up to 500 characters to open on a non-operating day.");
        Audit(c, tx, status.Date, "NonOperatingOverride", actor, terminal, "NonOperating", "Open", overrideReason.Trim());
    }

    internal static void Audit(NpgsqlConnection c, NpgsqlTransaction tx, DateOnly date, string operation,
        string actor, string? terminal, string? previous, string? next, string reason) =>
        Execute(c, tx, """
            insert into studio_calendar_audit(business_date,operation,actor,terminal_id,previous_state,new_state,reason)
            values($1,$2,$3,$4,$5,$6,$7)
            """, date, operation, actor, terminal, previous, next, reason);
}
