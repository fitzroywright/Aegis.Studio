using Common.Storage;
using Aegis.Studio.Web.Operations;

namespace Aegis.Studio.Web.Storage;

public sealed class StorageFailureMiddleware(RequestDelegate next, ILogger<StorageFailureMiddleware> logger)
{
    public async Task InvokeAsync(HttpContext context)
    {
        try { await next(context); }
        catch (StorageException error) when (context.Request.Path.StartsWithSegments("/api"))
        {
            logger.LogWarning(error, "Recoverable storage failure Code={Code} Trace={Trace} Path={Path}", error.Code, context.TraceIdentifier, context.Request.Path);
            if (context.Response.HasStarted) { context.Abort(); return; }
            context.Response.Clear();
            context.Response.Headers.CacheControl = "no-store";
            int status = error.Code == "STORAGE-MISSING-001" ? StatusCodes.Status404NotFound
                : error.Code.Contains("INTEGRITY", StringComparison.OrdinalIgnoreCase) ? StatusCodes.Status409Conflict
                : StatusCodes.Status503ServiceUnavailable;
            var problem = status switch
            {
                404 => new StudioError(status,error.Code,"warning","Studio could not find this file.",
                    "Ask a Studio administrator to restore the original file.",AdministratorRequired:true),
                409 => new StudioError(status,error.Code,"warning","Studio could not verify this file’s integrity.",
                    "Ask a Studio administrator to restore and verify the original file.",AdministratorRequired:true),
                _ => new StudioError(status,error.Code,"system","Studio could not reach file storage.",
                    "Check the record and try once more. Share the reference if storage remains unavailable.",Retryable:true,Cause:error)
            };
            await problem.ExecuteAsync(context);
        }
    }
}
