using System.Security.Claims;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Pos;
using Aegis.Studio.Web.Workflow;
using Common.Calendar;
using Common.Calendar.Hosting;
using Common.Diagnostics;

namespace Aegis.Studio.Web.Calendars;

internal sealed record ManualHolidayRequest(string Name, DateOnly Date, DateOnly? ObservedDate,
    string Reason, string? OverrideKey, bool Suppressed);

internal static class StudioCalendarEndpoints
{
    internal static void AddStudioBusinessCalendar(this IServiceCollection services, IConfiguration configuration, bool isolated)
    {
        services.AddCommonCalendar();
        services.AddSingleton<StudioCalendarStore>();
        services.AddSingleton<StudioBusinessDays>();
        services.AddSingleton<IBusinessCalendarStore>(p => p.GetRequiredService<StudioCalendarStore>());
        services.AddSingleton<ICalendarExceptionStore>(p => p.GetRequiredService<StudioCalendarStore>());
        services.AddSingleton<IPublicHolidayStore>(p => p.GetRequiredService<StudioCalendarStore>());
        services.AddSingleton<IHolidaySynchronizationStore>(p => p.GetRequiredService<StudioCalendarStore>());
        services.AddDiagnosticCheck<StudioCalendarDiagnosticCheck>();
        if (configuration.GetValue<bool>("Studio:BusinessCalendar:Notifications:Enabled"))
            services.AddHostedService<StudioCalendarNotificationWorker>();
        if (isolated || !configuration.GetValue<bool>("Studio:BusinessCalendar:NagerDateEnabled")) return;
        services.AddHttpClient<NagerDateHolidayProvider>();
        services.AddTransient<IPublicHolidayProvider>(p => p.GetRequiredService<NagerDateHolidayProvider>());
        if (configuration.GetValue<bool>("Studio:BusinessCalendar:AutomaticSynchronization"))
            services.AddCommonCalendarSynchronization(new CalendarSynchronizationOptions("Nager.Date")
            {
                Interval = TimeSpan.FromDays(configuration.GetValue("Studio:BusinessCalendar:SynchronizationDays", 30))
            });
    }

    internal static void MapStudioBusinessCalendar(this WebApplication app)
    {
        var group = app.MapGroup("/api/admin/business-calendar").RequireAuthorization(
            new Microsoft.AspNetCore.Authorization.AuthorizeAttribute { Roles = "Administrator" });
        group.MapGet("/", (DateOnly? from, StudioDatabase db, IEnumerable<IPublicHolidayProvider> providers) =>
            RegisterEndpoints.Run(() =>
            {
                using var c = db.OpenConnection();
                var settings = StudioCalendarStore.ReadSettings(c, null);
                var date = from ?? StudioBusinessDays.Today(c, null);
                var exceptions = StudioCalendarStore.ReadExceptions(c, null);
                var holidays = StudioCalendarStore.ReadList<PublicHoliday>(c, null, """
                    select payload::text from studio_calendar_holidays order by holiday_year,holiday_key,manual desc
                    """);
                var calendar = settings.Schedules.Count == 0 ? null :
                    new BusinessCalendarSnapshot(StudioCalendarStore.ToCalendar(settings), HolidayRecords.ApplyOverrides(holidays), exceptions);
                var frozen = StudioCalendarStore.ReadList<CalendarDay>(c, null,
                    "select payload::text from studio_calendar_days").ToDictionary(day => day.Date);
                var preview = Enumerable.Range(0, Math.Min(31, DateOnly.MaxValue.DayNumber - date.DayNumber + 1))
                    .Select(date.AddDays).Select(day => frozen.GetValueOrDefault(day) ?? calendar?.GetDay(day))
                    .Where(day => day is not null);
                return Results.Ok(new
                {
                    settings, date, exceptions, holidays, preview,
                    synchronizationEnabled = providers.Any(),
                    synchronization = StudioCalendarStore.ReadList<HolidaySyncRun>(c, null,
                        "select payload::text from studio_calendar_sync_runs order by completed_at desc limit 25")
                });
            }));
        group.MapPut("/settings", (StudioCalendarSettings request, ClaimsPrincipal user, StudioCalendarStore store) =>
            RegisterEndpoints.Run(() => { store.SaveSettings(request, WorkflowStore.Name(user)); return Results.NoContent(); }));
        group.MapPut("/exceptions", (CalendarException request, ClaimsPrincipal user, StudioCalendarStore store) =>
            RegisterEndpoints.Run(() => { store.SaveException(request, WorkflowStore.Name(user)); return Results.NoContent(); }));
        group.MapDelete("/exceptions/{date}", (DateOnly date, ClaimsPrincipal user, StudioCalendarStore store) =>
            RegisterEndpoints.Run(() => { store.RemoveException(date, WorkflowStore.Name(user)); return Results.NoContent(); }));
        group.MapPut("/holidays", (ManualHolidayRequest request, ClaimsPrincipal user, StudioCalendarStore store) =>
            RegisterEndpoints.Run(() =>
            {
                store.SaveHoliday(new(request.Name, request.Date, "JM", "Public", "Manual",
                    ObservedDate: request.ObservedDate, OverrideReason: request.Reason, Suppressed: request.Suppressed),
                    request.OverrideKey, WorkflowStore.Name(user));
                return Results.NoContent();
            }));
        group.MapPost("/synchronize", async Task<IResult> (StudioCalendarStore store, HolidaySynchronizer synchronizer,
            IEnumerable<IPublicHolidayProvider> providers, CancellationToken token) =>
        {
            var provider = providers.SingleOrDefault();
            if (provider is null) return StudioError.Conflict("Enable a licensed holiday provider before synchronizing.", "holiday_provider_disabled");
            var calendar = (await store.GetCalendarsAsync(token)).SingleOrDefault();
            if (calendar is null) return StudioError.Conflict("Save an operating calendar before synchronizing.", "calendar_not_configured");
            var run = await synchronizer.SynchronizeAsync(calendar, provider, token);
            if (run is null) return StudioError.Conflict("Synchronization is already running.", "holiday_sync_running");
            return Results.Ok(run);
        });
    }
}
