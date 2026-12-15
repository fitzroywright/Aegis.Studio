using System.Diagnostics;
using Aegis.Studio.Web.Persistence;
using Common.Calendar;
using Common.Diagnostics;

namespace Aegis.Studio.Web.Calendars;

internal sealed class StudioCalendarDiagnosticCheck(StudioDatabase database, StudioBusinessDays days,
    IHolidaySynchronizationStore sync, IEnumerable<IPublicHolidayProvider> providers, TimeProvider clock,
    IConfiguration configuration) : IDiagnosticCheck
{
    public string Name => "Studio Business Calendar";

    public async Task<DiagnosticResult> RunAsync(CancellationToken cancellationToken = default)
    {
        var timer = Stopwatch.StartNew();
        using var c = database.OpenConnection();
        var settings = StudioCalendarStore.ReadSettings(c, null);
        List<string> warnings = [];
        if (settings.Schedules.Count == 0)
            warnings.Add("Operating calendar setup is pending.");
        else
        {
            try { _ = StudioCalendarStore.ReadCalendar(c, null, settings); }
            catch (ArgumentException) { warnings.Add("The operating calendar configuration is invalid."); }
        }
        if (warnings.Count == 0 || settings.Schedules.Count == 0)
        {
            var status = days.GetStatus(includeRegisterDetails: false);
            if (status.State == "ClosureRequired")
                warnings.Add($"Business date {status.OutstandingDate:yyyy-MM-dd} requires reconciliation.");
        }
        if (providers.Any())
        {
            var history = await sync.GetHistoryAsync(StudioCalendarStore.CalendarId, cancellationToken);
            var success = history.FirstOrDefault(x => x.Succeeded);
            if (success is null) warnings.Add("Holiday synchronization has no successful run.");
            else if (clock.GetUtcNow() - success.CompletedAt >
                TimeSpan.FromDays(configuration.GetValue("Studio:BusinessCalendar:SynchronizationDays", 30) + 7))
                warnings.Add("Downloaded holiday data is stale.");
            if (history.FirstOrDefault() is { Succeeded: false })
                warnings.Add("The latest holiday synchronization failed.");
        }
        return warnings.Count == 0
            ? new(Name, DiagnosticStatus.Healthy, "Calendar checks passed.", timer.Elapsed)
            : new(Name, DiagnosticStatus.Warning, string.Join(" ", warnings), timer.Elapsed);
    }
}
