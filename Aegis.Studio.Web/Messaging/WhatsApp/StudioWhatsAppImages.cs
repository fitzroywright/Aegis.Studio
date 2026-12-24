using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text.Json;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Storage;
using Common.Secrets;
using Npgsql;
using static Aegis.Studio.Web.Messaging.StudioUnifiedMessaging;
using static Aegis.Studio.Web.Messaging.WhatsApp.StudioWhatsAppWebhook;

namespace Aegis.Studio.Web.Messaging.WhatsApp;

internal sealed class StudioWhatsAppImages(IHttpClientFactory clients,
    ISecretProvider secrets, AttachmentStore attachments, StudioDatabase database)
{
    private const int MaximumImageBytes = 5 * 1024 * 1024;
    internal const string RejectedCode = "ImageRejected";

    internal async Task ImportAsync(StudioWhatsAppOptions sender, WhatsAppEvent item, WhatsAppIncoming incoming, Guid conversationId,
        Guid messageId, CancellationToken token)
    {
        var media = Field(Field(item.Payload, "message"), "image");
        string? mediaId = Text(media, "id");
        if (!StudioWhatsAppOptions.IsMetaId(mediaId)) throw Rejected();

        string sourceKey = $"whatsapp:{sender.Scope}:{incoming.Id}";
        var attachment = attachments.GetBySourceKey(sourceKey);
        if (attachment is null)
        {
            var (bytes, mime, filename) = await DownloadAsync(sender, mediaId!, media, token);
            attachment = await attachments.AddBytesAsync(conversationId, filename, mime, bytes, "External",
                "WhatsApp", token, sourceKey, correlationId: messageId.ToString("D"));
        }
        if (attachment.ConversationId != conversationId) throw Rejected();

        using var connection = database.OpenConnection();
        using var command = new NpgsqlCommand("""
            with linked as (
                update studio_whatsapp_messages
                set metadata=jsonb_set(metadata,'{attachmentId}',to_jsonb($2::uuid))
                where message_id=$1 returning message_id
            )
            update studio_messages set body=$3 from linked
            where id=linked.message_id and body like 'WhatsApp image (open in WhatsApp). %'
            """, connection);
        Add(command, messageId, attachment.Id, incoming.Body);
        await command.ExecuteNonQueryAsync(token);
    }

    private async Task<(byte[] Bytes, string Mime, string FileName)> DownloadAsync(
        StudioWhatsAppOptions sender, string mediaId, JsonElement media, CancellationToken token)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        deadline.CancelAfter(TimeSpan.FromSeconds(30));
        CancellationToken ct = deadline.Token;

        string? accessToken = await ReadSecretAsync(secrets, sender.AccessTokenSecretName, ct);
        if (accessToken is null) throw new WhatsAppDispatchException("ImageTokenUnavailable");

        using var client = clients.CreateClient(StudioWhatsAppChannel.ClientName);
        client.MaxResponseContentBufferSize = 64 * 1024;
        using var lookup = Request($"https://graph.facebook.com/{sender.GraphApiVersion}/{mediaId}?phone_number_id={sender.PhoneNumberId}", accessToken);
        using var metadata = await client.SendAsync(lookup, HttpCompletionOption.ResponseContentRead, ct);
        metadata.EnsureSuccessStatusCode();
        using var json = JsonDocument.Parse(await metadata.Content.ReadAsByteArrayAsync(ct));
        var info = json.RootElement;
        var size = Field(info, "file_size");
        var mime = Text(info, "mime_type");
        var extension = mime switch { "image/jpeg" => "jpg", "image/png" => "png", _ => null };
        if (Text(info, "id") != mediaId || extension is null ||
            size.ValueKind != JsonValueKind.Number || !size.TryGetInt32(out int length) ||
            length <= 0 || length > MaximumImageBytes || length > attachments.MaximumBytes ||
            !Uri.TryCreate(Text(info, "url"), UriKind.Absolute, out var url) ||
            url.Scheme != Uri.UriSchemeHttps || url.Host != "lookaside.fbsbx.com" || !url.IsDefaultPort ||
            !string.IsNullOrEmpty(url.UserInfo))
            throw Rejected();

        byte[] expected = ParseHash(Text(info, "sha256"));
        if (Text(media, "sha256") is { } webhookHash &&
            !CryptographicOperations.FixedTimeEquals(expected, ParseHash(webhookHash)))
            throw Rejected();
        if (Text(media, "mime_type") is { } webhookMime && !webhookMime.Equals(mime, StringComparison.OrdinalIgnoreCase))
            throw Rejected();

        using var request = Request(url.AbsoluteUri, accessToken);
        using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
        response.EnsureSuccessStatusCode();
        if (response.Content.Headers.ContentLength is long declared && declared != length) throw Rejected();
        if (response.Content.Headers.ContentType?.MediaType is { } responseMime &&
            responseMime != mime && responseMime != "application/octet-stream") throw Rejected();

        await using var stream = await response.Content.ReadAsStreamAsync(ct);
        byte[] bytes = new byte[length];
        await stream.ReadExactlyAsync(bytes, ct);
        if (await stream.ReadAsync(new byte[1], ct) != 0 ||
            !CryptographicOperations.FixedTimeEquals(expected, SHA256.HashData(bytes)) ||
            !MatchesImageFormat(bytes, mime!))
            throw Rejected();

        return (bytes, mime!, $"Image.{extension}");
    }

    private static HttpRequestMessage Request(string url, string token)
    {
        var request = new HttpRequestMessage(HttpMethod.Get, url);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        return request;
    }

    private static byte[] ParseHash(string? hash)
    {
        if (hash is not { Length: 44 or 64 }) throw Rejected();
        try
        {
            byte[] bytes = hash.Length == 64 ? Convert.FromHexString(hash) : Convert.FromBase64String(hash);
            return bytes.Length == 32 ? bytes : throw Rejected();
        }
        catch (FormatException)
        {
            throw Rejected();
        }
    }

    private static bool MatchesImageFormat(ReadOnlySpan<byte> bytes, string mime) => mime == "image/jpeg"
        ? bytes.StartsWith(new byte[] { 0xff, 0xd8, 0xff }) && bytes.EndsWith(new byte[] { 0xff, 0xd9 })
        : bytes.StartsWith(new byte[] { 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a }) &&
          bytes.EndsWith(new byte[] { 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82 });

    private static WhatsAppDispatchException Rejected() => new(RejectedCode);
}
