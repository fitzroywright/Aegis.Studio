using System.Security.Claims;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;

namespace Aegis.Studio.Web.Authentication;

internal static class StudioPreviewAccess
{
    internal const string ComingSoonPath = "/coming-soon";
    private static readonly object RetiredSession = new();

    internal static bool IsRetiredLogin(string? login)
    {
        if (string.IsNullOrWhiteSpace(login)) return false;
        ReadOnlySpan<char> name = login.AsSpan().Trim();
        int domain = name.LastIndexOf('\\');
        if (domain >= 0) name = name[(domain + 1)..];
        int suffix = name.IndexOf('@');
        if (suffix >= 0) name = name[..suffix];
        return name.Equals("studio.admin", StringComparison.OrdinalIgnoreCase);
    }

    internal static bool IsPrivateDemoAdministrator(string login, string? configuredLogin) =>
        !string.IsNullOrWhiteSpace(configuredLogin) && string.Equals(login.Trim(), configuredLogin.Trim(), StringComparison.OrdinalIgnoreCase);

    internal static async Task RejectRetiredCookie(CookieValidatePrincipalContext context)
    {
        context.HttpContext.Items[RetiredSession] = true;
        context.RejectPrincipal();
        await context.HttpContext.SignOutAsync(context.Scheme.Name);
    }

    internal static async Task GuardAsync(HttpContext context, RequestDelegate next)
    {
        if (context.Request.Path == ComingSoonPath)
        {
            await next(context);
            return;
        }

        if (!context.Items.ContainsKey(RetiredSession) && !IsRetiredLogin(context.User.FindFirstValue("login_name")))
        {
            await next(context);
            return;
        }

        context.Response.Headers.CacheControl = "no-store";
        if (context.Request.Path.StartsWithSegments("/api"))
            context.Response.StatusCode = StatusCodes.Status403Forbidden;
        else
            context.Response.Redirect(ComingSoonPath);
    }

    internal static IResult Page(HttpContext context)
    {
        context.Response.Headers.CacheControl = "no-store";
        return Results.Stream(typeof(StudioPreviewAccess).Assembly.GetManifestResourceStream(
            "Aegis.Studio.Web.Authentication.ComingSoon.html")!, "text/html; charset=utf-8");
    }
}
