namespace Aegis.Studio.Web.Configuration;

internal static class InstallationBranding
{
    public const string ProductName = "Aegis.Studio";

    public static string CustomerName(IConfiguration? configuration)
    {
        string? configuredName = configuration?["Branding:CustomerName"]?.Trim();
        return string.IsNullOrEmpty(configuredName) ? ProductName : configuredName;
    }
}
