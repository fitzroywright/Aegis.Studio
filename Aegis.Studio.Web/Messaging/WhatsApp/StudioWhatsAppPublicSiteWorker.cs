using System.Text.Json;
using Aegis.Studio.Web.Intake;
using Aegis.Studio.Web.Operations;

namespace Aegis.Studio.Web.Messaging.WhatsApp;

internal sealed class StudioWhatsAppPublicSiteWorker(IConfiguration configuration, StudioWhatsAppSettings settings,
    StudioWhatsAppInbound inbound, Aegis.Studio.Web.Persistence.StudioDatabase database,
    ILogger<StudioWhatsAppPublicSiteWorker> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken token)
    {
        if (!settings.RealEnabled || !configuration.GetValue<bool>("PublicSite:WhatsAppExchangeEnabled")) return;
        int interval = Math.Clamp(configuration.GetValue("PublicSite:WhatsAppPollSeconds", 8), 5, 60);
        int failures = 0;
        while (!token.IsCancellationRequested)
        {
            try
            {
                using var site = new PublicSiteClient(configuration);
                await SynchronizeAsync(site, token);
                failures = 0;
            }
            catch (Exception error) when (!token.IsCancellationRequested)
            {
                failures = Math.Min(6, failures + 1);
                logger.LogWarning("PublicSite WhatsApp exchange will retry. ErrorType={ErrorType}", error.GetType().Name);
            }

            int delay = Math.Min(300, interval * (1 << failures));
            await Task.Delay(TimeSpan.FromMilliseconds(delay * 1000 + Random.Shared.Next(250, 1250)), token);
        }
    }

    internal async Task SynchronizeAsync(PublicSiteClient site, CancellationToken token)
    {
        string? cursor = null;
        var seen = new HashSet<string>(StringComparer.Ordinal);
        for (int page = 0; page < 5; page++)
        {
            string path = "/api/v1/whatsapp/events" + (cursor is null ? "" : "?cursor=" + Uri.EscapeDataString(cursor));
            var feed = await site.Get(path, token);
            var accounts = settings.Senders.Where(sender => !sender.IsSimulation)
                .Select(sender => sender.MessagingAccountId).ToHashSet(StringComparer.Ordinal);
            if (!accounts.SetEquals(feed.GetProperty("accountIds").EnumerateArray().Select(account => account.GetString() ?? "")))
                throw new InvalidOperationException("The PublicSite WhatsApp accounts do not match Studio.");

            var items = feed.GetProperty("items");
            if (items.GetArrayLength() > 20)
                throw new InvalidOperationException("The PublicSite WhatsApp feed exceeded its configured page size.");
            PublicSiteSyncStatus.RecordSuccess(database, configuration, "WhatsApp event retrieval");

            foreach (var item in items.EnumerateArray())
            {
                token.ThrowIfCancellationRequested();
                var id = item.GetProperty("id").GetGuid();
                int attempt = item.GetProperty("attempts").GetInt32();
                var sender = settings.ForWebhook(item.GetProperty("accountId").GetString(),
                    item.GetProperty("phoneNumberId").GetString());
                if (sender is null)
                    throw new InvalidOperationException("A PublicSite WhatsApp event belongs to a sender outside this Studio.");
                string disposition = "review";
                try
                {
                    var events = StudioWhatsAppWebhook.Parse(item.GetProperty("envelope"), settings);
                    if (events is { Count: 1 } && events[0].Scope == sender.Scope &&
                        events[0].Kind == item.GetProperty("kind").GetString() &&
                        (events[0].Kind != "message" || ValidProviderTime(events[0])))
                    {
                        var next = events[0];
                        if (next.Kind == "message" && item.TryGetProperty("mediaId", out var staged) &&
                            staged.ValueKind == JsonValueKind.String && staged.TryGetGuid(out Guid mediaId) && mediaId == id)
                        {
                            var payload = JsonSerializer.SerializeToElement(new
                            {
                                message = StudioWhatsAppWebhook.Field(next.Payload, "message"),
                                contact = StudioWhatsAppWebhook.Field(next.Payload, "contact"),
                                publicSiteMediaId = mediaId
                            });
                            next = next with { Payload = payload };
                        }
                        await inbound.EnqueueAsync([next], token);
                        disposition = "imported";
                    }
                }
                catch (Npgsql.NpgsqlException) when (!token.IsCancellationRequested)
                {
                    disposition = "retry";
                    logger.LogWarning("A PublicSite WhatsApp event could not be durably staged.");
                }

                await site.Post($"/api/v1/whatsapp/events/{id:D}/ack", new { disposition, attempt }, token);
                PublicSiteSyncStatus.RecordSuccess(database, configuration, "WhatsApp acknowledgments");
            }

            if (!feed.GetProperty("hasMore").GetBoolean()) return;
            cursor = feed.GetProperty("nextCursor").GetString();
            if (string.IsNullOrWhiteSpace(cursor) || cursor.Length > 100 || !seen.Add(cursor))
                throw new InvalidOperationException("The PublicSite WhatsApp feed cursor did not advance.");
        }
    }

    private static bool ValidProviderTime(WhatsAppEvent item) => long.TryParse(
        StudioWhatsAppWebhook.Text(StudioWhatsAppWebhook.Field(item.Payload, "message"), "timestamp"),
        System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out long seconds) &&
        seconds > 0 && seconds <= DateTimeOffset.UtcNow.ToUnixTimeSeconds() + 300;
}
