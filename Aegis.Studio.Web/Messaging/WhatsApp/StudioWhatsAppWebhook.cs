using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Common.Secrets;
using Common.Messaging.Channels.WhatsApp;
using Microsoft.AspNetCore.Http.Features;

namespace Aegis.Studio.Web.Messaging.WhatsApp;

internal sealed record WhatsAppEvent(string Scope, string Key, string Kind, string Participant, JsonElement Payload);
internal sealed record WhatsAppIncoming(string Id, string Sender, string Name, string Type, string Body,
    DateTimeOffset At, string? ReplyTo, string? BusinessScopedUserId);

internal static class StudioWhatsAppWebhook
{
    private const int MaximumBody = 3 * 1024 * 1024;

    internal static void Map(WebApplication app)
    {
        var webhook = app.MapGroup("/api/webhooks/whatsapp").AllowAnonymous();
        webhook.MapGet("", VerifyAsync);
        webhook.MapPost("", ReceiveAsync).DisableAntiforgery();
    }

    private static async Task<IResult> VerifyAsync(HttpContext context, StudioWhatsAppSettings settings, ISecretProvider secrets)
    {
        if (!settings.RealEnabled) return Results.NotFound();
        var query = context.Request.Query;
        string challenge = query["hub.challenge"].ToString();
        if (query["hub.mode"] != "subscribe" || query["hub.verify_token"].Count != 1 ||
            query["hub.challenge"].Count != 1 || challenge.Length is 0 or > 128)
            return Results.StatusCode(403);

        string? expected = await ReadSecretAsync(secrets, settings.VerifyTokenSecretName, context.RequestAborted);
        if (expected is null) return Results.StatusCode(503);
        context.Response.Headers.CacheControl = "no-store";
        return FixedToken(expected, query["hub.verify_token"].ToString())
            ? Results.Text(challenge)
            : Results.StatusCode(403);
    }

    private static async Task<IResult> ReceiveAsync(HttpContext context, StudioWhatsAppSettings settings,
        ISecretProvider secrets, StudioWhatsAppInbound inbound)
    {
        if (!settings.RealEnabled) return Results.NotFound();
        var request = context.Request;
        if (request.Headers["X-Hub-Signature-256"].Count != 1) return Results.StatusCode(403);
        if (request.ContentLength > MaximumBody) return Results.StatusCode(413);
        if (context.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } limit)
            limit.MaxRequestBodySize = MaximumBody;

        using var data = new MemoryStream();
        byte[] buffer = new byte[32 * 1024];
        try
        {
            int count;
            while ((count = await request.Body.ReadAsync(buffer, context.RequestAborted)) > 0)
            {
                if (data.Length + count > MaximumBody) return Results.StatusCode(413);
                data.Write(buffer, 0, count);
            }
        }
        catch (BadHttpRequestException error) when (error.StatusCode == 413)
        {
            return Results.StatusCode(413);
        }

        string? appSecret = await ReadSecretAsync(secrets, settings.AppSecretName, context.RequestAborted);
        if (appSecret is null) return Results.StatusCode(503);
        if (!SignatureMatches(appSecret, data.GetBuffer().AsSpan(0, (int)data.Length), request.Headers["X-Hub-Signature-256"].ToString()))
            return Results.StatusCode(403);

        try
        {
            using var json = JsonDocument.Parse(data.GetBuffer().AsMemory(0, (int)data.Length));
            var events = Parse(json.RootElement, settings);
            if (events is null) return Results.StatusCode(403);
            await inbound.EnqueueAsync(events, context.RequestAborted);
            return Results.Ok();
        }
        catch (JsonException)
        {
            return Results.BadRequest();
        }
        catch (Npgsql.NpgsqlException)
        {
            return Results.StatusCode(503);
        }
    }

    internal static async Task<string?> ReadSecretAsync(ISecretProvider provider, string name, CancellationToken token)
    {
        try
        {
            string? value = await provider.GetAsync(name, token);
            return string.IsNullOrWhiteSpace(value) ? null : value.Trim();
        }
        catch (Exception) when (!token.IsCancellationRequested)
        {
            return null;
        }
    }

    internal static bool FixedToken(string expected, string provided) =>
        CryptographicOperations.FixedTimeEquals(SHA256.HashData(Encoding.UTF8.GetBytes(expected)), SHA256.HashData(Encoding.UTF8.GetBytes(provided)));

    internal static bool SignatureMatches(string secret, ReadOnlySpan<byte> raw, string header)
    {
        if (header.Length != 71 || !header.StartsWith("sha256=", StringComparison.Ordinal)) return false;
        Span<byte> supplied = stackalloc byte[32];
        return Convert.FromHexString(header.AsSpan(7), supplied, out _, out _) == System.Buffers.OperationStatus.Done &&
            CryptographicOperations.FixedTimeEquals(HMACSHA256.HashData(Encoding.UTF8.GetBytes(secret), raw), supplied);
    }

    // A Meta app can serve several accounts. Accept only matching changes in a mixed batch.
    internal static IReadOnlyList<WhatsAppEvent>? Parse(JsonElement root, StudioWhatsAppSettings settings)
    {
        if (Text(root, "object") != "whatsapp_business_account") return null;
        List<WhatsAppEvent> events = [];
        bool matched = false;
        foreach (var entry in Array(root, "entry"))
        {
            string? accountId = Text(entry, "id");
            foreach (var change in Array(entry, "changes"))
            {
                if (Text(change, "field") != "messages") continue;
                var value = Field(change, "value");
                var sender = settings.ForWebhook(accountId, Text(Field(value, "metadata"), "phone_number_id"));
                if (sender is null || Text(value, "messaging_product") != "whatsapp") continue;
                matched = true;
                foreach (var message in Array(value, "messages"))
                {
                    string? number = StudioWhatsAppOptions.Normalize(Text(message, "from"));
                    string? id = Text(message, "id");
                    if (number is null || !sender.Allows(number) || !WhatsAppMessageChannel.IsMessageId(id)) continue;
                    var contact = Array(value, "contacts").FirstOrDefault(c => Text(c, "wa_id") == Text(message, "from"));
                    events.Add(new(sender.Scope, "message:" + id, "message", number,
                        JsonSerializer.SerializeToElement(new { message, contact = contact.ValueKind == JsonValueKind.Undefined ? (JsonElement?)null : contact })));
                }
                foreach (var status in Array(value, "statuses"))
                {
                    string? number = StudioWhatsAppOptions.Normalize(Text(status, "recipient_id"));
                    string? id = Text(status, "id");
                    string? state = Text(status, "status");
                    if (number is null || !sender.Allows(number) || !WhatsAppMessageChannel.IsMessageId(id) ||
                        state is not ("sent" or "delivered" or "read" or "failed")) continue;
                    if (!long.TryParse(Text(status, "timestamp"), NumberStyles.None, CultureInfo.InvariantCulture, out long timestamp)) continue;
                    events.Add(new(sender.Scope, $"status:{id}:{state}:{timestamp}", "status", number, status));
                }
            }
        }
        return matched ? events : null;
    }

    internal static WhatsAppIncoming ReadIncoming(WhatsAppEvent item, DateTimeOffset now)
    {
        var message = Field(item.Payload, "message");
        var contact = Field(item.Payload, "contact");
        string type = Text(message, "type") ?? "unknown";
        var data = Field(message, type);
        string body = type switch
        {
            "text" => Text(data, "body") ?? "Empty WhatsApp message",
            "audio" => IsVoice(data) ? "Voice note" : "Audio attachment",
            "image" => ImageBody(data),
            "video" => Text(data, "caption")?.Trim() is { Length: > 0 } video ? video : "Video attachment",
            "document" => Text(data, "caption")?.Trim() is { Length: > 0 } document ? document : "Document attachment",
            "location" => string.Join("\n", new[] { Text(data, "name"), Text(data, "address"), Coordinates(data) }.Where(x => !string.IsNullOrEmpty(x))),
            "reaction" => Text(data, "emoji") is { Length: > 0 } emoji ? "Reaction: " + emoji : "Reaction removed",
            "button" => Text(data, "text") ?? "Button reply",
            "interactive" => Text(Field(data, "button_reply"), "title") ?? Text(Field(data, "list_reply"), "title") ?? "Interactive reply",
            _ => "Unsupported WhatsApp message (" + type[..Math.Min(type.Length, 64)] + ")."
        };
        string? name = Text(Field(contact, "profile"), "name");
        return new(Text(message, "id")!, Text(contact, "wa_id") ?? Text(message, "from") ?? item.Participant,
            string.IsNullOrWhiteSpace(name) ? item.Participant : name[..Math.Min(150, name.Length)],
            type, body, Timestamp(message, now), Text(Field(message, "context"), "id") ??
                (type == "reaction" ? Text(data, "message_id") : null),
            Text(message, "from_user_id") ?? Text(contact, "user_id"));
    }

    private static string ImageBody(JsonElement image) =>
        Text(image, "caption")?.Trim() is { Length: > 0 } caption ? caption : "Image attachment";

    internal static bool IsVoice(JsonElement media) => Field(media, "voice").ValueKind == JsonValueKind.True;
    internal static string? Text(JsonElement value, string key) => Field(value, key) is { ValueKind: JsonValueKind.String } element ? element.GetString() : null;
    internal static JsonElement Field(JsonElement value, string key) =>
        value.ValueKind == JsonValueKind.Object && value.TryGetProperty(key, out var element) ? element : default;
    internal static IEnumerable<JsonElement> Array(JsonElement value, string key) =>
        Field(value, key) is { ValueKind: JsonValueKind.Array } element ? element.EnumerateArray() : [];
    internal static DateTimeOffset Timestamp(JsonElement item, DateTimeOffset now) =>
        long.TryParse(Text(item, "timestamp"), NumberStyles.None, CultureInfo.InvariantCulture, out long seconds) &&
        seconds >= 0 && seconds <= now.ToUnixTimeSeconds() ? DateTimeOffset.FromUnixTimeSeconds(seconds) : now;

    private static string Coordinates(JsonElement location)
    {
        var lat = Field(location, "latitude");
        var lng = Field(location, "longitude");
        return lat.ValueKind == JsonValueKind.Number && lng.ValueKind == JsonValueKind.Number &&
            lat.TryGetDouble(out double latitude) && lng.TryGetDouble(out double longitude) &&
            latitude is >= -90 and <= 90 && longitude is >= -180 and <= 180
            ? FormattableString.Invariant($"Location: {latitude}, {longitude}") : "WhatsApp location";
    }
}
