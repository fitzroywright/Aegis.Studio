using System.IO.Compression;
using System.Text;
using System.Security.Cryptography;
using System.Text.Json;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Intake;
using Aegis.Studio.Web.Storage;
using Common.Messaging;
using Common.Messaging.Channels.WhatsApp;
using Npgsql;
using static Aegis.Studio.Web.Messaging.StudioUnifiedMessaging;
using static Aegis.Studio.Web.Messaging.WhatsApp.StudioWhatsAppWebhook;

namespace Aegis.Studio.Web.Messaging.WhatsApp;

internal sealed class StudioWhatsAppMedia(IHttpClientFactory clients,
    IChannelSecretResolver secrets, AttachmentStore attachments, StudioDatabase database, StudioWhatsAppAudio? audio = null,
    IConfiguration? configuration = null)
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
        Guid? staged = !sender.IsSimulation && Guid.TryParse(Text(item.Payload, "publicSiteMediaId"), out var stagedId)
            ? stagedId : null;
        var original = attachments.GetBySourceKey(sourceKey);
        if (original is null)
        {
            var (bytes, format) = sender.IsSimulation
                ? ValidateSimulation(incoming.Type, media, simulatedBytes ?? throw Rejected())
                : staged is Guid id ? await DownloadStagedAsync(id, incoming.Type, media, token)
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
        if (staged is Guid complete && configuration is not null)
        {
            using var site = new PublicSiteClient(configuration);
            await site.Post($"/api/v1/whatsapp/media/{complete:D}/ack", new { }, token);
        }
    }

    private async Task<(byte[] Bytes, Format Format)> DownloadStagedAsync(Guid id, string type, JsonElement media,
        CancellationToken token)
    {
        try
        {
            using var site = new PublicSiteClient(configuration ?? throw new InvalidOperationException());
            int limit = (int)Math.Min(MaximumMediaBytes(type), attachments.MaximumBytes);
            var (bytes, contentType, sha) = await site.WhatsAppMedia(id, limit, token);
            var format = Describe(contentType);
            if (format?.Type != type || (Text(media, "mime_type") is string expectedType && Describe(expectedType)?.Mime != format.Mime) ||
                !Matches(bytes, format.Mime) || !CryptographicOperations.FixedTimeEquals(ParseHash(sha), SHA256.HashData(bytes)) ||
                (Text(media, "sha256") is string expectedHash &&
                 !CryptographicOperations.FixedTimeEquals(ParseHash(expectedHash), ParseHash(sha))))
                throw Rejected();
            return (bytes, format);
        }
        catch (HttpRequestException error) when (error.StatusCode == System.Net.HttpStatusCode.Conflict)
        {
            throw new WhatsAppDispatchException("MediaPendingAtPublicSite");
        }
        catch (HttpRequestException error) when (error.StatusCode is System.Net.HttpStatusCode.UnprocessableEntity or System.Net.HttpStatusCode.NotFound)
        {
            throw Rejected();
        }
        catch (InvalidDataException)
        {
            throw Rejected();
        }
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
        using var client = clients.CreateClient(StudioWhatsAppChannel.ClientName);
        var transport = new WhatsAppMessageChannel(client, sender.TransportOptions(), secrets);
        WhatsAppDownloadedMedia downloaded;
        try
        {
            int maximum = (int)Math.Min(MaximumMediaBytes(type), attachments.MaximumBytes);
            downloaded = await transport.DownloadMediaAsync(mediaId, maximum,
                Text(media, "sha256"), Text(media, "mime_type"), mime => Describe(mime)?.Type == type, token);
        }
        catch (InvalidDataException)
        {
            throw Rejected();
        }
        var format = Describe(downloaded.ContentType) ?? throw Rejected();
        if (!Matches(downloaded.Bytes, format.Mime))
            throw Rejected();
        return (downloaded.Bytes, format);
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

    internal sealed record Format(string Type, string Mime, string Extension)
    {
        public int Limit => MaximumMediaBytes(Type);
    }

    private static int MaximumMediaBytes(string type) => type switch
    {
        "image" => 5 * 1024 * 1024,
        "audio" or "video" => 16 * 1024 * 1024,
        "document" => UploadLimit,
        _ => throw Rejected()
    };

    internal static Format? Describe(string? contentType)
    {
        string? mime = contentType?.Split(';', 2)[0].Trim().ToLowerInvariant();
        return mime switch
        {
            "image/jpeg" => new("image", mime, "jpg"),
            "image/png" => new("image", mime, "png"),
            "video/mp4" => new("video", mime, "mp4"),
            "video/3gpp" => new("video", mime, "3gp"),
            "audio/aac" => new("audio", mime, "aac"),
            "audio/amr" => new("audio", mime, "amr"),
            "audio/mp4" => new("audio", mime, "m4a"),
            "audio/mpeg" => new("audio", mime, "mp3"),
            "audio/ogg" or "application/ogg" => new("audio", "audio/ogg", "ogg"),
            "application/pdf" => new("document", mime, "pdf"),
            "text/plain" => new("document", mime, "txt"),
            "application/msword" => new("document", mime, "doc"),
            "application/vnd.ms-excel" => new("document", mime, "xls"),
            "application/vnd.ms-powerpoint" => new("document", mime, "ppt"),
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document" => new("document", mime, "docx"),
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" => new("document", mime, "xlsx"),
            "application/vnd.openxmlformats-officedocument.presentationml.presentation" => new("document", mime, "pptx"),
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
