using System.IO.Compression;
using System.Net.Http.Headers;
using System.Text;
using System.Security.Cryptography;
using System.Text.Json;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Storage;
using Common.Secrets;
using Npgsql;
using static Aegis.Studio.Web.Messaging.StudioUnifiedMessaging;
using static Aegis.Studio.Web.Messaging.WhatsApp.StudioWhatsAppWebhook;

namespace Aegis.Studio.Web.Messaging.WhatsApp;

internal sealed class StudioWhatsAppMedia(IHttpClientFactory clients,
    ISecretProvider secrets, AttachmentStore attachments, StudioDatabase database, StudioWhatsAppAudio? audio = null)
{
    internal const string RejectedCode = "MediaRejected";
    internal const int UploadLimit = 32 * 1024 * 1024;

    internal static bool Supports(string type) => type is "image" or "audio" or "video" or "document";

    internal async Task ImportAsync(StudioWhatsAppOptions sender, WhatsAppEvent item, WhatsAppIncoming incoming, Guid conversationId,
        Guid messageId, CancellationToken token, byte[]? simulatedBytes = null)
    {
        var media = Field(Field(item.Payload, "message"), incoming.Type);
        string? mediaId = Text(media, "id");
        if (!StudioWhatsAppOptions.IsMetaId(mediaId)) throw Rejected();

        string sourceKey = $"whatsapp:{sender.Scope}:{incoming.Id}";
        var original = attachments.GetBySourceKey(sourceKey);
        if (original is null)
        {
            var (bytes, format) = sender.IsSimulation
                ? ValidateSimulation(incoming.Type, media, simulatedBytes ?? throw Rejected())
                : await DownloadAsync(sender, mediaId!, incoming.Type, media, token);
            original = await attachments.AddBytesAsync(conversationId, SafeName(Text(media, "filename"), format.Extension, incoming.Type),
                format.Mime, bytes, "External", "WhatsApp", token, sourceKey, messageId.ToString("D"));
        }
        if (original.ConversationId != conversationId) throw Rejected();

        StudioAttachment playable = original;
        double? duration = null;
        if (incoming.Type == "audio" && IsVoice(media))
        {
            if (original.ContentType != "audio/ogg") throw Rejected();
            // The original is available even when conversion needs to be retried.
            playable = attachments.GetBySourceKey(sourceKey + ":mp3") ?? original;
            if (playable.Id == original.Id)
            {
                var converter = audio ?? throw new WhatsAppDispatchException("AudioConverterUnavailable");
                await using var source = await attachments.OpenReadAsync(original, token);
                var converted = await converter.ConvertAsync(source, toVoice: false, token);
                duration = converted.Seconds;
                playable = await attachments.AddBytesAsync(conversationId, "Voice note.mp3", "audio/mpeg", converted.Bytes,
                    "External", "WhatsApp", token, sourceKey + ":mp3", messageId.ToString("D"));
            }
            if (duration is null && audio is not null)
            {
                await using var source = await attachments.OpenReadAsync(playable, token);
                duration = await audio.DurationAsync(source, token);
            }
        }

        var linked = new { attachmentId = playable.Id, originalAttachmentId = original.Id,
            durationSeconds = duration, mimeType = playable.ContentType, size = playable.Size };
        using var connection = database.OpenConnection();
        using var command = new NpgsqlCommand("""
            with linked as (
                update studio_whatsapp_messages set metadata=metadata||$2::jsonb where message_id=$1 returning message_id
            )
            update studio_messages set body=$3 from linked where id=linked.message_id
            """, connection);
        Add(command, messageId, JsonSerializer.Serialize(linked), incoming.Body);
        await command.ExecuteNonQueryAsync(token);
    }

    internal async Task<(StudioAttachment File, Format Format, byte[] Bytes)> LoadOutboundAsync(Guid id, Guid conversation,
        bool voice, CancellationToken token)
    {
        var file = attachments.Get(id);
        if (file is null || file.ConversationId != conversation || file.Visibility != "External" ||
            file.Size <= 0 || file.Size > UploadLimit)
            throw new WhatsAppDispatchException("Choose a supported external attachment from this conversation.");
        var format = Describe(file.ContentType);
        if (format is null || file.Size > format.Limit || voice && format.Type != "audio") throw Rejected();
        await using var stream = await attachments.OpenReadAsync(file, token);
        byte[] bytes = new byte[checked((int)file.Size)];
        await stream.ReadExactlyAsync(bytes, token);
        if (await stream.ReadAsync(new byte[1], token) != 0 || !Matches(bytes, format.Mime) ||
            !CryptographicOperations.FixedTimeEquals(ParseHash(file.Sha256), SHA256.HashData(bytes)))
            throw Rejected();
        if (voice)
        {
            var converter = audio ?? throw new WhatsAppDispatchException("AudioConverterUnavailable");
            await using var source = new MemoryStream(bytes, writable: false);
            bytes = (await converter.ConvertAsync(source, toVoice: true, token)).Bytes;
            format = Describe("audio/ogg")!;
            if (bytes.Length > format.Limit || !Matches(bytes, format.Mime)) throw Rejected();
        }
        return (file, format, bytes);
    }

    private static (byte[], Format) ValidateSimulation(string type, JsonElement media, byte[] bytes)
    {
        var format = Describe(Text(media, "mime_type"));
        if (format is null || format.Type != type || bytes.Length > format.Limit || !Matches(bytes, format.Mime))
            throw Rejected();
        return (bytes, format);
    }

    private async Task<(byte[] Bytes, Format Format)> DownloadAsync(
        StudioWhatsAppOptions sender, string mediaId, string type, JsonElement media, CancellationToken token)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        deadline.CancelAfter(TimeSpan.FromSeconds(30));
        CancellationToken ct = deadline.Token;

        string? accessToken = await ReadSecretAsync(secrets, sender.AccessTokenSecretName, ct);
        if (accessToken is null) throw new WhatsAppDispatchException("MediaTokenUnavailable");

        using var client = clients.CreateClient(StudioWhatsAppChannel.ClientName);
        client.MaxResponseContentBufferSize = 64 * 1024;
        using var lookup = Request($"https://graph.facebook.com/{sender.GraphApiVersion}/{mediaId}?phone_number_id={sender.PhoneNumberId}", accessToken);
        using var metadata = await client.SendAsync(lookup, HttpCompletionOption.ResponseContentRead, ct);
        metadata.EnsureSuccessStatusCode();
        using var json = JsonDocument.Parse(await metadata.Content.ReadAsByteArrayAsync(ct));
        var info = json.RootElement;
        var size = Field(info, "file_size");
        var format = Describe(Text(info, "mime_type"));
        if (Text(info, "id") != mediaId || format is null || format.Type != type ||
            size.ValueKind != JsonValueKind.Number || !size.TryGetInt32(out int length) ||
            length <= 0 || length > format.Limit || length > attachments.MaximumBytes ||
            !Uri.TryCreate(Text(info, "url"), UriKind.Absolute, out var url) ||
            url.Scheme != Uri.UriSchemeHttps || url.Host != "lookaside.fbsbx.com" || !url.IsDefaultPort ||
            !string.IsNullOrEmpty(url.UserInfo))
            throw Rejected();

        byte[] expected = ParseHash(Text(info, "sha256"));
        if (Text(media, "sha256") is { } webhookHash &&
            !CryptographicOperations.FixedTimeEquals(expected, ParseHash(webhookHash)))
            throw Rejected();
        if (Text(media, "mime_type") is { } webhookMime && Describe(webhookMime)?.Mime != format.Mime)
            throw Rejected();

        using var request = Request(url.AbsoluteUri, accessToken);
        using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
        response.EnsureSuccessStatusCode();
        if (response.Content.Headers.ContentLength is long declared && declared != length) throw Rejected();
        if (response.Content.Headers.ContentType?.MediaType is { } responseMime &&
            Describe(responseMime)?.Mime != format.Mime && responseMime != "application/octet-stream") throw Rejected();

        await using var stream = await response.Content.ReadAsStreamAsync(ct);
        byte[] bytes = new byte[length];
        await stream.ReadExactlyAsync(bytes, ct);
        if (await stream.ReadAsync(new byte[1], ct) != 0 ||
            !CryptographicOperations.FixedTimeEquals(expected, SHA256.HashData(bytes)) ||
            !Matches(bytes, format.Mime))
            throw Rejected();

        return (bytes, format);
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

    internal sealed record Format(string Type, string Mime, string Extension, int Limit);

    internal static Format? Describe(string? contentType)
    {
        const int mb = 1024 * 1024;
        string? mime = contentType?.Split(';', 2)[0].Trim().ToLowerInvariant();
        return mime switch
        {
            "image/jpeg" => new("image", mime, "jpg", 5 * mb),
            "image/png" => new("image", mime, "png", 5 * mb),
            "video/mp4" => new("video", mime, "mp4", 16 * mb),
            "video/3gpp" => new("video", mime, "3gp", 16 * mb),
            "audio/aac" => new("audio", mime, "aac", 16 * mb),
            "audio/amr" => new("audio", mime, "amr", 16 * mb),
            "audio/mp4" => new("audio", mime, "m4a", 16 * mb),
            "audio/mpeg" => new("audio", mime, "mp3", 16 * mb),
            "audio/ogg" or "application/ogg" => new("audio", "audio/ogg", "ogg", 16 * mb),
            "application/pdf" => new("document", mime, "pdf", UploadLimit),
            "text/plain" => new("document", mime, "txt", UploadLimit),
            "application/msword" => new("document", mime, "doc", UploadLimit),
            "application/vnd.ms-excel" => new("document", mime, "xls", UploadLimit),
            "application/vnd.ms-powerpoint" => new("document", mime, "ppt", UploadLimit),
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document" => new("document", mime, "docx", UploadLimit),
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" => new("document", mime, "xlsx", UploadLimit),
            "application/vnd.openxmlformats-officedocument.presentationml.presentation" => new("document", mime, "pptx", UploadLimit),
            _ => null
        };
    }

    internal static string SafeName(string? name, string extension, string kind)
    {
        string leaf = Path.GetFileNameWithoutExtension(name?.Replace('\\', '/') ?? "");
        string stem = new(leaf.Where(c => char.IsLetterOrDigit(c) || c is ' ' or '-' or '_').Take(80).ToArray());
        return (string.IsNullOrWhiteSpace(stem) ? char.ToUpperInvariant(kind[0]) + kind[1..] : stem.Trim()) + "." + extension;
    }

    internal static bool Matches(byte[] bytes, string mime)
    {
        ReadOnlySpan<byte> data = bytes;
        return data.Length > 0 && (mime switch
        {
            "image/jpeg" => data.StartsWith(new byte[] { 255, 216, 255 }) && data.EndsWith(new byte[] { 255, 217 }),
            "image/png" => data.StartsWith(new byte[] { 137, 80, 78, 71, 13, 10, 26, 10 }) &&
                data.EndsWith(new byte[] { 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130 }),
            "video/mp4" or "video/3gpp" or "audio/mp4" => data.Length >= 12 && data[4..8].SequenceEqual("ftyp"u8),
            "audio/aac" => data.Length >= 7 && data[0] == 255 && (data[1] & 246) == 240,
            "audio/amr" => data.StartsWith("#!AMR\n"u8) || data.StartsWith("#!AMR-WB\n"u8),
            "audio/mpeg" => data.StartsWith("ID3"u8) || data.Length > 4 && data[0] == 255 && (data[1] & 224) == 224,
            "audio/ogg" => data.StartsWith("OggS"u8) && data[..Math.Min(data.Length, 512)].IndexOf("OpusHead"u8) >= 0,
            "application/pdf" => data.StartsWith("%PDF-"u8) && data[^Math.Min(data.Length, 1024)..].IndexOf("%%EOF"u8) >= 0,
            "text/plain" => PlainText(bytes),
            "application/msword" or "application/vnd.ms-powerpoint" or "application/vnd.ms-excel" =>
                data.StartsWith(new byte[] { 208, 207, 17, 224, 161, 177, 26, 225 }),
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document" => OfficeDocument(bytes, "word/document.xml"),
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" => OfficeDocument(bytes, "xl/workbook.xml"),
            "application/vnd.openxmlformats-officedocument.presentationml.presentation" => OfficeDocument(bytes, "ppt/presentation.xml"),
            _ => false
        });
    }

    private static bool PlainText(byte[] bytes)
    {
        if (System.Array.IndexOf(bytes, (byte)0) >= 0) return false;
        try { new UTF8Encoding(false, true).GetCharCount(bytes); return true; }
        catch (DecoderFallbackException) { return false; }
    }

    private static bool OfficeDocument(byte[] bytes, string part)
    {
        try
        {
            using var stream = new MemoryStream(bytes, writable: false);
            using var zip = new ZipArchive(stream, ZipArchiveMode.Read);
            return zip.Entries.Count <= 10000 && zip.GetEntry("[Content_Types].xml") is not null && zip.GetEntry(part) is not null;
        }
        catch (InvalidDataException) { return false; }
    }

    private static WhatsAppDispatchException Rejected() => new(RejectedCode);
}
