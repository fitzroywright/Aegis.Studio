using System.Text.Json.Serialization;
using Aegis.Studio.Web.Media;
using SkiaSharp;

namespace Aegis.Studio.Web.Bookings;

public sealed record BookingPromotionAsset(Guid Id, Guid Version, string? AltText = null);

public sealed record BookingPromotion(
    string? Headline = null,
    string? Description = null,
    BookingPromotionAsset? Image = null,
    BookingPromotionAsset? Audio = null,
    string? AudioTranscript = null,
    IReadOnlyList<BookingPromotionAsset>? Samples = null,
    IReadOnlyList<string>? Inclusions = null,
    long? PriceMinor = null,
    DateTimeOffset? StartsAt = null,
    DateTimeOffset? EndsAt = null,
    bool Featured = false,
    int? DisplayOrder = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)] bool HomepageBanner = false)
{
    internal IEnumerable<(BookingPromotionAsset Asset, bool Audio)> Assets()
    {
        if (Image is not null) yield return (Image, false);
        if (Audio is not null) yield return (Audio, true);
        foreach (var sample in Samples ?? []) yield return (sample, false);
    }

    internal void Validate(long price, long deposit)
    {
        if (Headline?.Length > 160 || Description?.Length > 2000 || AudioTranscript?.Length > 5000 ||
            Inclusions?.Count > 20 || Inclusions?.Any(x => string.IsNullOrWhiteSpace(x) || x.Length > 160) == true ||
            Samples?.Count > 8 || Samples?.Any(x => x is null) == true || DisplayOrder is < 0 or > 10000)
            throw new ArgumentException("Advertising text, inclusions, samples or display order exceed the supported limits.");
        if (HomepageBanner && (Image is null || string.IsNullOrWhiteSpace(Headline)))
            throw new ArgumentException("Add a promotional headline and cover image for the homepage banner.");
        if (StartsAt >= EndsAt)
            throw new ArgumentException("The promotion must end after it starts.");
        if (PriceMinor is long offer && (offer < deposit || offer >= price))
            throw new ArgumentException("The promotional price must cover the deposit and be lower than the standard price.");
        if (Audio is not null && string.IsNullOrWhiteSpace(AudioTranscript))
            throw new ArgumentException("Enter a transcript for the advertisement audio.");

        var ids = new HashSet<Guid>();
        foreach (var (asset, audio) in Assets())
        {
            if (asset.Id == Guid.Empty || asset.Version == Guid.Empty || !ids.Add(asset.Id))
                throw new ArgumentException("Choose distinct advertising media versions.");
            if (!audio && (string.IsNullOrWhiteSpace(asset.AltText) || asset.AltText.Length > 240))
                throw new ArgumentException("Enter alternative text (up to 240 characters) for every photograph.");
        }
    }
}

internal sealed record BookingPromotionMedia(string ContentType, byte[] Bytes, byte[]? Thumbnail = null)
{
    internal static BookingPromotionMedia Prepare(string type, byte[] bytes)
    {
        if (type is "audio/mpeg" or "audio/aac")
            return new(type, ValidateAudio(type, bytes));

        var format = type switch
        {
            "image/jpeg" => SKEncodedImageFormat.Jpeg,
            "image/png" => SKEncodedImageFormat.Png,
            "image/webp" => SKEncodedImageFormat.Webp,
            _ => throw new ArgumentException("Use JPEG, PNG or WebP for images and MP3 or AAC for audio.")
        };
        using var stream = new MemoryStream(bytes);
        try
        {
            using var decoded = StudioImageProcessor.DecodeOriented(stream, 24_000_000, format);
            using var image = StudioImageProcessor.ResizeMax(decoded, 1600, SKColors.Transparent);
            using var thumbnail = StudioImageProcessor.ResizeMax(decoded, 400, SKColors.Transparent);
            return new("image/webp", Encode(image), Encode(thumbnail));
        }
        catch (StudioUnsupportedImageException ex)
        {
            throw new ArgumentException(ex.Message, ex);
        }
    }

    private static byte[] Encode(SKBitmap bitmap)
    {
        using var image = SKImage.FromBitmap(bitmap);
        using var data = image.Encode(SKEncodedImageFormat.Webp, 82)
            ?? throw new ArgumentException("The image could not be optimized.");
        return data.ToArray();
    }

    private static readonly int[] Mpeg1Rates = [0,32,40,48,56,64,80,96,112,128,160,192,224,256,320];
    private static readonly int[] Mpeg2Rates = [0,8,16,24,32,40,48,56,64,80,96,112,128,144,160];
    private static readonly int[] SampleRates = [44100,48000,32000];

    private static byte[] ValidateAudio(string type, ReadOnlySpan<byte> bytes)
    {
        var error = new ArgumentException("Audio must contain valid MP3 or AAC (ADTS) frames matching its media type.");
        // Discard ID3 metadata so uploaded artwork and arbitrary tags are never published.
        if (bytes.StartsWith("ID3"u8))
        {
            if (bytes.Length < 10 || bytes[6..10].ToArray().Any(x => x > 127)) throw error;
            int tagLength = 10 + (bytes[6] << 21) + (bytes[7] << 14) + (bytes[8] << 7) + bytes[9];
            if (bytes[3] == 4 && (bytes[5] & 16) != 0) tagLength += 10;
            if (tagLength > bytes.Length) throw error;
            bytes = bytes[tagLength..];
        }
        if (type == "audio/mpeg" && bytes.Length >= 128 && bytes[^128..].StartsWith("TAG"u8))
            bytes = bytes[..^128];

        int offset = 0, frames = 0;
        while (offset < bytes.Length)
        {
            var frame = bytes[offset..];
            int size = type == "audio/mpeg" ? Mp3FrameLength(frame) : AacFrameLength(frame);
            if (size <= 0 || size > frame.Length) throw error;
            offset += size;
            frames++;
        }
        if (frames < 2) throw error;
        return bytes.ToArray();
    }

    private static int Mp3FrameLength(ReadOnlySpan<byte> frame)
    {
        if (frame.Length < 4 || frame[0] != 255 || (frame[1] & 230) != 226) return 0;
        int version = (frame[1] >> 3) & 3, rate = frame[2] >> 4, sample = (frame[2] >> 2) & 3;
        if (version == 1 || rate is 0 or 15 || sample == 3) return 0;
        int sampleRate = SampleRates[sample] / (version == 3 ? 1 : version == 2 ? 2 : 4);
        int bitrate = (version == 3 ? Mpeg1Rates : Mpeg2Rates)[rate];
        return (version == 3 ? 144000 : 72000) * bitrate / sampleRate + ((frame[2] >> 1) & 1);
    }

    private static int AacFrameLength(ReadOnlySpan<byte> frame)
    {
        if (frame.Length < 7 || frame[0] != 255 || (frame[1] & 246) != 240 || ((frame[2] >> 2) & 15) > 12) return 0;
        int headerLength = (frame[1] & 1) == 0 ? 9 : 7;
        int size = ((frame[3] & 3) << 11) | (frame[4] << 3) | (frame[5] >> 5);
        return size > headerLength ? size : 0;
    }
}
