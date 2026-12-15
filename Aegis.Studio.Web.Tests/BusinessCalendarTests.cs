using Aegis.Studio.Web.Calendars;
using Aegis.Studio.Web.Pos;
using Aegis.Studio.Web.FrontDesk;
using Common.Calendar;
using Microsoft.Extensions.Configuration;
using Npgsql;
using Xunit;

namespace Aegis.Studio.Web.Tests;

public sealed class BusinessCalendarTests
{
    private static readonly OperatingPeriod Hours = new(new(9, 0), new(17, 0));
    private static readonly WeeklyOperatingPeriod[] EveryDay =
        Enum.GetValues<DayOfWeek>().Select(day => new WeeklyOperatingPeriod(day, Hours)).ToArray();

    [StudioPostgresFact]
    public void ExistingOverdueRegisterBlocksEveryTerminalBeforeActivationAndSurvivesMigration()
    {
        using var ctx = new IntegratedWorkflowTests.WorkflowContext();
        var overdue = ctx.OpenRegister("Old", "old-cashier");
        var today = AccountingStore.BusinessDate(DateTimeOffset.UtcNow);
        Backdate(ctx.Connection, overdue.Id, today.AddDays(-4));
        Execute(ctx.Connection, "drop table studio_calendar_audit,studio_calendar_days,studio_calendar_sync_runs,studio_calendar_holidays,studio_calendar_exceptions,studio_calendar_settings");
        var migrated = new AccountingStore(ctx.Database, new NullAccountingGateway());
        var status = new StudioBusinessDays(ctx.Database).GetStatus(true);
        Assert.Equal("ClosureRequired", status.State);
        Assert.Equal(today.AddDays(-4), status.OutstandingDate);
        Assert.Equal(overdue.Id, status.SessionId);
        Assert.Throws<InvalidOperationException>(() => migrated.OpenRegister("StudioWeb", "new-cashier", 0));
        Assert.Throws<InvalidOperationException>(() => migrated.MoveCash(overdue.Id,
            new(Guid.NewGuid(), "CashIn", 1, "Test", "test"), "old-cashier"));
        migrated.SubmitCount(overdue.Id, new(0, "Counted"), "old-cashier");
        Assert.Throws<UnauthorizedAccessException>(() => migrated.CloseRegister(overdue.Id, "old-cashier", false));
        migrated.CloseRegister(overdue.Id, "manager", true);
        Assert.Equal("Open", migrated.OpenRegister("StudioWeb", "new-cashier", 0).Status);
    }

    [StudioPostgresFact]
    public void CalendarEditsPreserveMissedDayAndNoActivityClearsItsObligation()
    {
        using var ctx = new IntegratedWorkflowTests.WorkflowContext();
        var today = AccountingStore.BusinessDate(DateTimeOffset.UtcNow);
        var prior = today.AddDays(-1);
        var store = new StudioCalendarStore(ctx.Database);
        store.SaveSettings(Settings(prior, EveryDay) with { ActivationDate = today }, "admin");
        Execute(ctx.Connection, """
            update studio_calendar_settings set payload=jsonb_set(payload,'{ActivationDate}',to_jsonb($1::date))
            """, prior);
        store.SaveSettings(Settings(prior, [new(prior.AddDays(-1).DayOfWeek, Hours)]), "admin");
        var days = new StudioBusinessDays(ctx.Database);
        Assert.Equal(prior, days.GetStatus(true).OutstandingDate);
        Assert.Throws<InvalidOperationException>(() => ctx.Accounting.OpenRegister("StudioWeb", "cashier", 0));
        Assert.Equal("NoActivity", ctx.Accounting.SignDay(prior, "manager", "No staff or register activity", true).State);
        Assert.Equal("NonOperating", days.GetStatus(true).State);
        Assert.Throws<InvalidOperationException>(() => ctx.Accounting.OpenRegister("StudioWeb", "cashier", 0));
        Assert.Throws<ArgumentException>(() => ctx.Accounting.OpenRegister("StudioWeb", "manager", 0, mayOverride: true));
        Assert.Equal("Open", ctx.Accounting.OpenRegister("StudioWeb", "manager", 0, "Emergency opening", true).Status);
    }

    [StudioPostgresFact]
    public async Task MultipleRegistersRequireSeparateClosureAndOpeningIsSerialized()
    {
        using var ctx = new IntegratedWorkflowTests.WorkflowContext();
        var accounting = ctx.Accounting;
        var today = AccountingStore.BusinessDate(DateTimeOffset.UtcNow);
        new StudioCalendarStore(ctx.Database).SaveSettings(Settings(today, EveryDay), "admin");
        var attempts = await Task.WhenAll(Enumerable.Range(0, 2).Select(i => Task.Run(() =>
        {
            try { return accounting.OpenRegister("StudioWeb", $"cashier-{i}", 0); }
            catch (InvalidOperationException) { return null; }
        })));
        var first = Assert.Single(attempts.OfType<RegisterSession>());
        var second = ctx.OpenRegister("Other", "other-user");
        accounting.SubmitCount(first.Id, new(0, null), first.CashierUserId);
        accounting.CloseRegister(first.Id, first.CashierUserId, false);
        Assert.Throws<InvalidOperationException>(() => accounting.SignDay(today, "manager", "Review"));
        accounting.SubmitCount(second.Id, new(0, null), second.CashierUserId);
        accounting.CloseRegister(second.Id, second.CashierUserId, false);
        accounting.SignDay(today, "manager", "Review");
        Assert.Throws<InvalidOperationException>(() => accounting.OpenRegister("StudioWeb", "cashier", 0));
        Assert.Throws<UnauthorizedAccessException>(() => accounting.ReopenDay("cashier", "Correct a missed register payment", false));
        accounting.ReopenDay("admin", "Correct a missed register payment", true);
        Assert.Equal("Open", accounting.OpenRegister("StudioWeb", "cashier", 0).Status);
    }

    [StudioPostgresFact]
    public async Task HolidaySynchronizationLeaseIsDatabaseBackedAndManualRecordsSurviveReplacement()
    {
        using var ctx = new IntegratedWorkflowTests.WorkflowContext();
        var store = new StudioCalendarStore(ctx.Database);
        var today = AccountingStore.BusinessDate(DateTimeOffset.UtcNow);
        var id = StudioCalendarStore.CalendarId;
        var original = new PublicHoliday("Holiday", today, "JM", "Public", "Test");
        await using (var lease = await store.TryAcquireAsync(id, default))
        {
            Assert.NotNull(lease);
            Assert.Null(await new StudioCalendarStore(ctx.Database).TryAcquireAsync(id, default));
            var now = DateTimeOffset.UtcNow;
            await lease.CompleteAsync(new(Guid.NewGuid(), id, "Test", now, now, today.Year, true, null), [original], default);
        }
        store.SaveHoliday(original with { Name = "Corrected", OverrideReason = "Reviewed" }, original.Key, "admin");
        await using (var lease = await store.TryAcquireAsync(id, default))
        {
            var now = DateTimeOffset.UtcNow;
            await lease!.CompleteAsync(new(Guid.NewGuid(), id, "Test", now, now, today.Year, true, null), [original], default);
        }
        Assert.Equal("Corrected", Assert.Single(await store.GetHolidaysAsync(id, default)).Name);
        Assert.Equal(2, (await store.GetHistoryAsync(id, default)).Count);
    }

    [StudioPostgresFact]
    public async Task ExternalBookingPaymentCanPostOutsideOperatingDaysButInPersonPaymentNeedsARegister()
    {
        await using var fixture = await FrontDeskBookingRequestTests.DatabaseFixture.Create();
        var today = AccountingStore.BusinessDate(DateTimeOffset.UtcNow);
        var store = new StudioCalendarStore(fixture.Database);
        store.SaveSettings(Settings(today, EveryDay), "admin");
        store.SaveException(new(today, "Emergency", []), "admin");
        var disabled = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Studio:Payments:RegisterManagementEnabled"] = "false"
        }).Build();
        var bookings = new FrontDeskBookingRequestStore(fixture.Database);
        var booking = bookings.Create(new(fixture.Workspace, "Client", "client@example.com", "Portrait",
            today.AddDays(1), 80m, "JMD", null), "cashier");
        Assert.Throws<InvalidOperationException>(() =>
            bookings.RecordDeposit(booking.Id, new(20m, "JMD", "Cash", "cash-payment"), "cashier", configuration: disabled));
        var paid = bookings.RecordDeposit(booking.Id, new(20m, "JMD", "Card", "online-payment"), "Website", external: true);
        Assert.Equal(20m, paid.RecordedDeposit);
        Assert.Equal(20m, fixture.Accounting.GetReport(today).Deposits);
    }

    private static StudioCalendarSettings Settings(DateOnly activation, IReadOnlyList<WeeklyOperatingPeriod> periods) =>
        new("Studio", activation, [new(activation, periods, HolidayOperatingPolicy.Closed)]);

    private static void Backdate(NpgsqlConnection c, Guid id, DateOnly date) =>
        Execute(c, "update studio_register_sessions set opened_at_utc=($1::date::timestamp at time zone 'America/Jamaica') where id=$2", date, id);

    private static void Execute(NpgsqlConnection c, string sql, params object[] args)
    {
        using var command = new NpgsqlCommand(sql, c);
        foreach (var arg in args) command.Parameters.AddWithValue(arg);
        command.ExecuteNonQuery();
    }
}
