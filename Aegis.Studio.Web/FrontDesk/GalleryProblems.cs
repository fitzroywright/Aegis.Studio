using System.Net;
using System.Text.Json;
using Aegis.Studio.Web.Intake;
using Aegis.Studio.Web.Operations;

namespace Aegis.Studio.Web.FrontDesk;

internal static class GalleryProblems
{
    internal static StudioError ForReferenceFailure(Exception error, IConfiguration config, string failure)
    {
        StudioError System(string code, string reason, string resolution, bool administratorRequired = true, bool retryable = false) =>
            new(502, code, "system", failure + " " + reason, resolution, retryable, administratorRequired, error);

        if (ExternalIntegrationIsolation.Enabled(config))
            return System("gallery_integration_paused", "Studio’s external integrations are paused.",
                "Ask a Studio administrator to check the integration policy for this environment.");
        return error switch
        {
            PublicSiteResponseException { Code: "watermark_disabled" } =>
                System("gallery_preview_processing_disabled", "The reference site has protected preview processing disabled.",
                    "Ask a Studio administrator to enable preview processing and rebuild any missing gallery previews."),
            PublicSiteResponseException { Code: "preview_media_pending" or "media_pending" } =>
                new(409, "gallery_preview_media_pending", "warning", failure + " The reference site is missing some gallery images.",
                    "Wait for Gallery Preparation to finish. If the gallery stays staged, ask a Studio administrator to rebuild its protected previews."),
            PublicSiteResponseException { Code: "invalid_gallery_settings" } =>
                StudioError.Validation("Enter a gallery title and select the cover and display order from this gallery."),
            PublicSiteResponseException { Code: "invalid_gallery_expiry" } =>
                StudioError.Validation("Choose a future expiration within the studio’s access policy and existing gallery expiration."),
            PublicSiteResponseException { Code: "gallery_unavailable" } =>
                new(409, "gallery_state_changed", "warning", failure + " The gallery changed on the reference site.",
                    "Reopen the gallery status in Studio and choose the action available for its current state."),
            PublicSiteResponseException { Code: "demo_preview_disabled" } =>
                System("gallery_demo_preview_disabled", "The reference site has demo preview disabled.",
                    "Ask a Studio administrator to enable demo preview on the paired reference site."),
            HttpRequestException { StatusCode: HttpStatusCode.NotFound or HttpStatusCode.MethodNotAllowed } =>
                System("gallery_reference_version", "The reference site does not support this gallery operation.",
                    "Ask a Studio administrator to deploy the matching Public Site release and confirm the configured gallery origins."),
            HttpRequestException { StatusCode: HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden } =>
                System("gallery_integration_access", "The reference site rejected Studio’s integration credentials.",
                    "Ask a Studio administrator to check the gallery integration credential and permissions."),
            HttpRequestException { HttpRequestError: HttpRequestError.SecureConnectionError } =>
                System("gallery_reference_tls", "Studio could not establish a trusted connection to the reference site.",
                    "Ask a Studio administrator to check the reference site’s HTTPS certificate and configured origins."),
            PublicSiteConfigurationException or UriFormatException =>
                System("gallery_configuration", "Studio’s reference site settings are incomplete or invalid.",
                    "Ask a Studio administrator to check both HTTPS origins and the scoped gallery credential."),
            JsonException =>
                System("gallery_reference_response", "The reference site returned an incompatible response.",
                    "Ask a Studio administrator to check that the Studio and Public Site releases match."),
            OperationCanceledException or HttpRequestException { StatusCode: null or HttpStatusCode.BadGateway
                or HttpStatusCode.ServiceUnavailable or HttpStatusCode.GatewayTimeout } =>
                System("gallery_reference_unreachable", "The reference site did not respond successfully.",
                    "Check the connection and try once more. If it still fails, share the reference below with a Studio administrator.",
                    administratorRequired: false, retryable: true),
            _ => System("gallery_reference_rejected", "The reference site rejected the gallery operation.",
                "Share the reference below with a Studio administrator.")
        };
    }

    internal static bool IsReferenceFailure(Exception error) => error is HttpRequestException or OperationCanceledException
        or JsonException or PublicSiteConfigurationException or UriFormatException;
}
