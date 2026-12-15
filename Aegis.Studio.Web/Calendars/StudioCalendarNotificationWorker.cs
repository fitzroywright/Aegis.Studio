using Aegis.Studio.Web.Notifications;
using Aegis.Studio.Web.Persistence;
using Common.Calendar;
using static Aegis.Studio.Web.Production.CommercialTemplateStore;

namespace Aegis.Studio.Web.Calendars;

internal sealed class StudioCalendarNotificationWorker(StudioDatabase database, StudioBusinessDays days,
    IHolidaySynchronizationStore sync, NotificationService notifications, IConfiguration configuration,
    TimeProvider clock, ILogger<StudioCalendarNotificationWorker> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromMinutes(5), clock);
        while (await timer.WaitForNextTickAsync(stoppingToken))
        {
            try { await CheckAsync(stoppingToken); }
            catch (Exception ex) when (!stoppingToken.IsCancellationRequested)
            {
                logger.LogWarning("Business calendar notification check failed ({FailureType}).", ex.GetType().Name);
            }
        }
    }

    private async Task CheckAsync(CancellationToken token)
    {
        var options = configuration.GetSection("Studio:BusinessCalendar:Notifications");
        var recipients = options.GetSection("Recipients").Get<string[]>() ?? [];
        if (recipients.Length == 0) return;
        var status = days.GetStatus(includeRegisterDetails: true);
        var now = clock.GetUtcNow();
        using var c = database.OpenConnection();
        var settings = StudioCalendarStore.ReadSettings(c, null);
        if (status.OutstandingDate is DateOnly date && options.GetValue("UnresolvedDay", true))
            Publish("UnresolvedBusinessDay", "Previous business day requires closing", status.Message!,
                $"{date:yyyy-MM-dd}:{status.SessionId}");
        if (settings.ActivationDate <= status.Date)
        {
            var calendar = StudioCalendarStore.ReadCalendar(c, null, settings);
            var lead = TimeSpan.FromMinutes(Math.Clamp(options.GetValue("ReminderMinutes", 30), 5, 180));
            using var q = Command(c, null, """
                select id,terminal_id,opened_at_utc from studio_register_sessions where closed_at_utc is null
                """);
            using var r = q.ExecuteReader();
            while (r.Read())
            {
                var id = r.GetGuid(0);
                var terminal = r.GetString(1);
                var opened = r.GetFieldValue<DateTimeOffset>(2);
                var openingDate = calendar.GetLocalDate(opened);
                var closing = calendar.GetOperatingHours(openingDate).LastOrDefault()?.Closes;
                if (closing is null || closing <= opened) continue;
                if (options.GetValue("OverdueRegister", true) && now >= closing)
                    Publish("OverdueRegister", "Register remains open", $"Close and reconcile {terminal} for {openingDate:yyyy-MM-dd}.", id.ToString());
                else if (options.GetValue("ClosingReminder", true) && now >= closing - lead && now < closing)
                    Publish("ClosingReminder", "Register closing reminder", $"{terminal} is approaching scheduled closing time.", id.ToString());
            }
        }

        if (options.GetValue("SynchronizationFailure", true))
        {
            var latest = (await sync.GetHistoryAsync(StudioCalendarStore.CalendarId, token)).FirstOrDefault();
            if (latest is { Succeeded: false })
                Publish("HolidaySyncFailure", "Holiday synchronization failed",
                    latest.Error ?? "Review the holiday provider status.", latest.CompletedAt.ToString("yyyy-MM-dd"));
        }

        void Publish(string eventType, string subject, string body, string key)
        {
            foreach (var user in recipients)
            {
                token.ThrowIfCancellationRequested();
                notifications.PublishCalendarAlert(user, eventType, subject, body, key, options.GetValue("Slack", false));
            }
        }
    }
}
