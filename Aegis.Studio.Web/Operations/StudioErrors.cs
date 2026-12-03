using Microsoft.AspNetCore.Http.HttpResults;
using Microsoft.AspNetCore.Routing;

namespace Aegis.Studio.Web.Operations;

internal sealed record StudioError(
    int StatusCode, string Code, string Kind, string Error, string? NextStep = null,
    bool Retryable = false, bool AdministratorRequired = false, Exception? Cause = null)
    : IResult, IStatusCodeHttpResult
{
    int? IStatusCodeHttpResult.StatusCode => StatusCode;

    internal static StudioError Validation(string message) => new(400, "validation_failed", "validation", message);
    internal static StudioError Conflict(string message, string code = "action_blocked") => new(409, code, "warning", message);
    internal static StudioError Unexpected(Exception? cause = null) => new(500, "unexpected_failure", "system",
        "Studio could not finish this request.", "Check the record for changes and contact a Studio administrator with the reference below.",
        AdministratorRequired: true, Cause: cause);

    internal static StudioError? ForStatus(int status) => status switch
    {
        400 => Validation("Studio could not read this request. Check the required fields and submit again."),
        401 => new(401, "sign_in_required", "permission", "Your Studio session is unavailable.", "Sign in again from a new tab."),
        403 => new(403, "permission_required", "permission", "Your role cannot perform this action.",
            "Ask a Studio administrator to review your role and access to this record.", AdministratorRequired: true),
        404 => new(404, "record_not_found", "warning", "Studio could not find this item.", "Open it again from the current list."),
        429 => new(429, "rate_limited", "warning", "Too many requests reached Studio.", "Wait briefly before trying again.", Retryable: true),
        >= 500 => Unexpected() with { StatusCode = status },
        _ => null
    };

    public async Task ExecuteAsync(HttpContext context)
    {
        string? reference = Kind == "system" ? context.TraceIdentifier : null;
        var endpoint = (context.GetEndpoint() as RouteEndpoint)?.RoutePattern.RawText;
        if (reference is not null)
        {
            var logger = context.RequestServices.GetRequiredService<ILogger<StudioError>>();
            logger.LogError(Cause, "Studio request failed ReferenceId={ReferenceId} ErrorCode={ErrorCode} Route={Route} Status={Status}",
                reference, Code, endpoint, StatusCode);
        }

        context.Response.StatusCode = StatusCode;
        context.Response.ContentLength = null;
        context.Response.Headers.CacheControl = "no-store";
        await context.Response.WriteAsJsonAsync(new
        {
            code = Code, kind = Kind, error = Error, nextStep = NextStep,
            retryable = Retryable, administratorRequired = AdministratorRequired, referenceId = reference,
            diagnostics = reference is not null && context.User.IsInRole(StudioRoleNames.Administrator)
                ? new { code = Code, status = StatusCode, referenceId = reference } : null
        }, options: null, contentType: "application/problem+json", cancellationToken: context.RequestAborted);
    }
}
