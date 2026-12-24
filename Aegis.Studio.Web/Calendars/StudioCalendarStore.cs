using System.Text.Json;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Pos;
using Common.Calendar;
using Npgsql;
using static Aegis.Studio.Web.Production.CommercialTemplateStore;

namespace Aegis.Studio.Web.Calendars;

public sealed record StudioCalendarSettings(string Name, DateOnly? ActivationDate, IReadOnlyList<WeeklySchedule> Schedules);

public sealed class StudioCalendarStore(StudioDatabase database) : IBusinessCalendarStore, IPublicHolidayStore,
    ICalendarExceptionStore, IHolidaySynchronizationStore
{
    public static readonly Guid CalendarId = new("a4b20790-88d4-445d-b22c-f807bf341a51");
    internal static readonly StudioCalendarSettings Default = new("Studio Business Calendar", null, []);
    internal const string TimeZoneId = "America/Jamaica";

    internal static void EnsureSchema(NpgsqlConnection connection, NpgsqlTransaction transaction) =>
        Execute(connection, transaction, """
            create table if not exists studio_calendar_settings(
                singleton boolean primary key check(singleton),
                payload jsonb not null);
            create table if not exists studio_calendar_exceptions(
                business_date date primary key, payload jsonb not null);
            create table if not exists studio_calendar_holidays(
                holiday_key text not null, source text not null, holiday_year integer not null,
                manual boolean not null, payload jsonb not null,
                primary key(holiday_key,source,manual));
            create unique index if not exists ix_studio_calendar_manual_key
                on studio_calendar_holidays(holiday_key) where manual;
            create table if not exists studio_calendar_sync_runs(
                id uuid primary key, completed_at timestamptz not null, payload jsonb not null);
            create table if not exists studio_calendar_days(
                business_date date primary key, operating boolean not null, payload jsonb not null);
            create index if not exists ix_studio_register_sessions_overdue
                on studio_register_sessions(opened_at_utc,id) where closed_at_utc is null;
            create table if not exists studio_calendar_audit(
                id bigint generated always as identity primary key, business_date date not null,
                operation text not null, actor text not null, terminal_id text,
                previous_state text, new_state text, reason text not null,
                occurred_at timestamptz not null default clock_timestamp());
            create index if not exists ix_studio_calendar_audit_date on studio_calendar_audit(business_date,id desc);
            """);

    internal static StudioCalendarSettings ReadSettings(NpgsqlConnection c, NpgsqlTransaction? tx)
    {
        using var q = Command(c, tx, "select payload::text from studio_calendar_settings where singleton");
        return q.ExecuteScalar() is string data ? JsonSerializer.Deserialize<StudioCalendarSettings>(data)! : Default;
    }

    internal static BusinessCalendar ToCalendar(StudioCalendarSettings settings) =>
        new(CalendarId, settings.Name, "JM", TimeZoneId, settings.Schedules);

    internal static BusinessCalendarSnapshot ReadCalendar(NpgsqlConnection c, NpgsqlTransaction? tx,
        StudioCalendarSettings settings) => new(ToCalendar(settings), ReadHolidays(c, tx), ReadExceptions(c, tx));

    internal static IReadOnlyList<PublicHoliday> ReadHolidays(NpgsqlConnection c, NpgsqlTransaction? tx) =>
        HolidayRecords.ApplyOverrides(ReadList<PublicHoliday>(c, tx, "select payload::text from studio_calendar_holidays"));

    internal static IReadOnlyList<CalendarException> ReadExceptions(NpgsqlConnection c, NpgsqlTransaction? tx) =>
        ReadList<CalendarException>(c, tx, "select payload::text from studio_calendar_exceptions order by business_date");

    internal static IReadOnlyList<T> ReadList<T>(NpgsqlConnection c, NpgsqlTransaction? tx, string sql)
    {
        using var q = Command(c, tx, sql);
        using var r = q.ExecuteReader();
        List<T> result = [];
        while (r.Read()) result.Add(JsonSerializer.Deserialize<T>(r.GetString(0))!);
        return result;
    }

    internal void SaveSettings(StudioCalendarSettings settings, string actor)
    {
        ArgumentNullException.ThrowIfNull(settings.Schedules);
        _ = new BusinessCalendarSnapshot(ToCalendar(settings), [], []);
        if (settings.ActivationDate is DateOnly activation &&
            !settings.Schedules.Any(s => s.EffectiveFrom <= activation && s.Periods.Count > 0))
            throw new ArgumentException("Set opening hours effective by the activation date.");
        Change(actor, "CalendarSettings", (c, tx, today) =>
        {
            var existing = ReadSettings(c, tx);
            if (existing.ActivationDate is DateOnly prior && prior <= today && settings.ActivationDate != prior)
                throw new InvalidOperationException("The active enforcement date is fixed.");
            if (settings.ActivationDate != existing.ActivationDate && settings.ActivationDate < today)
                throw new ArgumentException("Choose today or a future activation date.");
            Execute(c, tx, """
                insert into studio_calendar_settings(singleton,payload) values (true,$1::jsonb)
                on conflict(singleton) do update set payload=excluded.payload
                """, JsonSerializer.Serialize(settings));
            return new(today, JsonSerializer.Serialize(existing), JsonSerializer.Serialize(settings), "Updated calendar settings.");
        });
    }

    internal void SaveException(CalendarException exception, string actor) =>
        Change(actor, "CalendarException", (c, tx, today) =>
        {
            if (exception.Date < today) throw new ArgumentException("Choose today or a future date.");
            _ = new BusinessCalendarSnapshot(ToCalendar(ReadSettings(c, tx)), [], [exception]);
            var before = ReadException(c, tx, exception.Date);
            Execute(c, tx, """
                insert into studio_calendar_exceptions values($1,$2::jsonb)
                on conflict(business_date) do update set payload=excluded.payload
                """, exception.Date, JsonSerializer.Serialize(exception));
            return new(exception.Date, before, JsonSerializer.Serialize(exception), exception.Reason);
        });

    internal void RemoveException(DateOnly date, string actor) =>
        Change(actor, "RemoveCalendarException", (c, tx, today) =>
        {
            if (date < today) throw new ArgumentException("Choose today or a future date.");
            var before = ReadException(c, tx, date);
            if (before is null) throw new KeyNotFoundException("Calendar exception was not found.");
            Execute(c, tx, "delete from studio_calendar_exceptions where business_date=$1", date);
            return new(date, before, null, "Restored the effective schedule and holiday policy.");
        });

    internal void SaveHoliday(PublicHoliday holiday, string? overrideKey, string actor) =>
        Change(actor, "ManualHoliday", (c, tx, today) =>
        {
            if (holiday.OperatingDate < today || string.IsNullOrWhiteSpace(holiday.Name) ||
                string.IsNullOrWhiteSpace(holiday.OverrideReason))
                throw new ArgumentException("Supply a current or future holiday, name and reason.");
            var manual = holiday with
            {
                CountryCode = "JM", Region = null, Source = "Manual", ExternalId = overrideKey,
                Classification = "Public", SynchronizedAt = null
            };
            using var prior = Command(c, tx, """
                select payload::text from studio_calendar_holidays where holiday_key=$1 order by manual desc,source limit 1
                """, manual.Key);
            var before = prior.ExecuteScalar() as string;
            if (overrideKey is not null && before is null)
                throw new ArgumentException("Choose an existing holiday to override.");
            if (before is not null && JsonSerializer.Deserialize<PublicHoliday>(before)!.OperatingDate < today)
                throw new ArgumentException("Only current or future holidays can be overridden.");
            SaveHoliday(c, tx, manual, manual: true);
            return new(manual.OperatingDate, before, JsonSerializer.Serialize(manual), manual.OverrideReason!);
        });

    private static string? ReadException(NpgsqlConnection c, NpgsqlTransaction tx, DateOnly date)
    {
        using var q = Command(c, tx, "select payload::text from studio_calendar_exceptions where business_date=$1", date);
        return q.ExecuteScalar() as string;
    }

    private sealed record CalendarChange(DateOnly Date, string? Previous, string? Next, string Reason);

    private void Change(string actor, string operation, Func<NpgsqlConnection, NpgsqlTransaction, DateOnly, CalendarChange> change)
    {
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        AccountingStore.LockRegister(c, tx);
        var today = StudioBusinessDays.Today(c, tx);
        StudioBusinessDays.FreezePast(c, tx, today, ReadSettings(c, tx));
        var result = change(c, tx, today);
        StudioBusinessDays.Audit(c, tx, result.Date, operation, actor, null, result.Previous, result.Next, result.Reason);
        tx.Commit();
    }

    private static void SaveHoliday(NpgsqlConnection c, NpgsqlTransaction tx, PublicHoliday holiday, bool manual) =>
        Execute(c, tx, """
            insert into studio_calendar_holidays values($1,$2,$3,$4,$5::jsonb)
            on conflict(holiday_key,source,manual) do update set holiday_year=excluded.holiday_year,payload=excluded.payload
            """, holiday.Key, holiday.Source, holiday.Date.Year, manual, JsonSerializer.Serialize(holiday));

    public async Task<IReadOnlyList<BusinessCalendar>> GetCalendarsAsync(CancellationToken cancellationToken)
    {
        await using var c = database.OpenConnection();
        await using var q = Command(c, null, "select payload::text from studio_calendar_settings where singleton");
        return await q.ExecuteScalarAsync(cancellationToken) is string data
            ? [ToCalendar(JsonSerializer.Deserialize<StudioCalendarSettings>(data)!)] : [];
    }

    public async Task<IReadOnlyList<CalendarException>> GetExceptionsAsync(Guid calendarId, CancellationToken cancellationToken)
    {
        RequireCalendar(calendarId);
        return await ReadListAsync<CalendarException>("select payload::text from studio_calendar_exceptions order by business_date", cancellationToken);
    }

    public async Task<IReadOnlyList<PublicHoliday>> GetHolidaysAsync(Guid calendarId, CancellationToken cancellationToken)
    {
        RequireCalendar(calendarId);
        return HolidayRecords.ApplyOverrides(await ReadListAsync<PublicHoliday>("select payload::text from studio_calendar_holidays", cancellationToken));
    }

    public Task<IReadOnlyList<HolidaySyncRun>> GetHistoryAsync(Guid calendarId, CancellationToken cancellationToken)
    {
        RequireCalendar(calendarId);
        return ReadListAsync<HolidaySyncRun>("select payload::text from studio_calendar_sync_runs order by completed_at desc", cancellationToken);
    }

    private async Task<IReadOnlyList<T>> ReadListAsync<T>(string sql, CancellationToken token)
    {
        await using var c = database.OpenConnection();
        await using var q = Command(c, null, sql);
        await using var r = await q.ExecuteReaderAsync(token);
        List<T> result = [];
        while (await r.ReadAsync(token)) result.Add(JsonSerializer.Deserialize<T>(r.GetString(0))!);
        return result;
    }

    public async Task<IHolidaySynchronizationLease?> TryAcquireAsync(Guid calendarId, CancellationToken cancellationToken)
    {
        RequireCalendar(calendarId);
        var c = database.OpenConnection();
        try
        {
            var tx = await c.BeginTransactionAsync(cancellationToken);
            await using var q = Command(c, tx, "select pg_try_advisory_xact_lock(hashtextextended('Studio:Calendar:Synchronization',0))");
            if ((bool)(await q.ExecuteScalarAsync(cancellationToken))!) return new Lease(c, tx);
            await tx.DisposeAsync();
        }
        catch
        {
            await c.DisposeAsync();
            throw;
        }
        await c.DisposeAsync();
        return null;
    }

    private static void RequireCalendar(Guid id)
    {
        if (id != CalendarId) throw new KeyNotFoundException("The Studio business calendar was not found.");
    }

    private sealed class Lease(NpgsqlConnection c, NpgsqlTransaction tx) : IHolidaySynchronizationLease
    {
        public async Task CompleteAsync(HolidaySyncRun run, IReadOnlyList<PublicHoliday> holidays, CancellationToken token)
        {
            if (run.Succeeded)
            {
                AccountingStore.LockRegister(c, tx);
                StudioBusinessDays.FreezePast(c, tx, StudioBusinessDays.Today(c, tx), ReadSettings(c, tx));
                await using var clear = Command(c, tx, """
                    delete from studio_calendar_holidays
                    where not manual and source=$1 and holiday_year between $2 and $3
                    """, run.Provider, run.FirstYear, run.FirstYear + 2);
                await clear.ExecuteNonQueryAsync(token);
                foreach (var holiday in holidays)
                {
                    token.ThrowIfCancellationRequested();
                    SaveHoliday(c, tx, holiday, manual: false);
                }
            }
            await using var record = Command(c, tx, """
                insert into studio_calendar_sync_runs values($1,$2,$3::jsonb)
                """, run.Id, run.CompletedAt, JsonSerializer.Serialize(run));
            await record.ExecuteNonQueryAsync(token);
            await tx.CommitAsync(token);
        }

        public async ValueTask DisposeAsync()
        {
            await tx.DisposeAsync();
            await c.DisposeAsync();
        }
    }
}
