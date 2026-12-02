using Aegis.Studio.Web.Operations;
using Microsoft.AspNetCore.Http.Features;

namespace Aegis.Studio.Web.Bookings;

internal static class BookingPromotionEndpoints
{
    private const int MaxBytes = 25 * 1024 * 1024;

    internal static void MapBookingPromotionMedia(this RouteGroupBuilder group)
    {
        group.MapGet("/synchronization", (StudioPublicBookingCatalogStore store, IConfiguration config) =>
            Results.Ok(store.GetCatalogSynchronization(PublicSiteSyncStatus.Source(config),
                config.GetValue<bool>("PublicSite:BookingCatalogPublishingEnabled") &&
                !ExternalIntegrationIsolation.Enabled(config))));

        group.MapPost("/{sessionId}/promotion-media", Upload);
        group.MapGet("/{sessionId}/promotion-media/{id:guid}/{version:guid}",
            (string sessionId, Guid id, Guid version, bool? thumbnail, HttpContext context, StudioPublicBookingCatalogStore store) =>
            {
                context.Response.Headers.CacheControl = "private, no-store";
                context.Response.Headers.XContentTypeOptions = "nosniff";
                var media = store.GetMedia(sessionId, id, version);
                if (media is null) return Results.NotFound();
                return Results.File(thumbnail == true ? media.Thumbnail ?? media.Bytes : media.Bytes,
                    media.ContentType, enableRangeProcessing: true);
            });
    }

    private static async Task<IResult> Upload(string sessionId, Guid? replace, HttpContext context,
        StudioPublicBookingCatalogStore store, IConfiguration config, CancellationToken ct)
    {
        var request = context.Request;
        var type = request.ContentType;
        bool audio = type is "audio/mpeg" or "audio/aac";
        if (!audio && type is not ("image/jpeg" or "image/png" or "image/webp"))
            return Results.BadRequest(new { error = "Use JPEG, PNG or WebP for images and MP3 or AAC for audio." });

        int limit = Math.Clamp(config.GetValue(audio ? "BookingPromotions:MaxAudioBytes" : "BookingPromotions:MaxImageBytes",
            audio ? 10 * 1024 * 1024 : 12 * 1024 * 1024), 1, MaxBytes);
        if (request.ContentLength > limit)
            return Results.Problem("The advertising upload exceeds the configured limit.", statusCode: 413);
        if (context.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } feature)
            feature.MaxRequestBodySize = limit;

        try
        {
            using var bytes = new MemoryStream();
            var buffer = new byte[81920];
            int read;
            while ((read = await request.Body.ReadAsync(buffer, ct)) != 0)
            {
                if (bytes.Length + read > limit)
                    return Results.Problem("The advertising upload exceeds the configured limit.", statusCode: 413);
                bytes.Write(buffer, 0, read);
            }
            return Results.Ok(store.StageMedia(sessionId, replace, BookingPromotionMedia.Prepare(type!, bytes.ToArray())));
        }
        catch (ArgumentException ex)
        {
            return Results.BadRequest(new { error = ex.Message });
        }
        catch (BadHttpRequestException ex) when (ex.StatusCode == 413)
        {
            return Results.Problem("The advertising upload exceeds the configured limit.", statusCode: 413);
        }
    }
}
