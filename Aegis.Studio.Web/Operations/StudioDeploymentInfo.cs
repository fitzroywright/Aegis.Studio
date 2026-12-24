using System.Globalization;
using System.Reflection;
using System.Text.Json;

namespace Aegis.Studio.Web.Operations;

public sealed record StudioDeploymentInfo(string Version, DateTimeOffset? DeployedAtUtc, DateTimeOffset? BuiltAtUtc)
{
    public static StudioDeploymentInfo Read(IConfiguration configuration, string contentRoot)
    {
        string? version = configuration["Deployment:Version"];
        string? buildDate = configuration["Deployment:BuiltAtUtc"];
        string? deployDate = configuration["Deployment:DeployedAtUtc"];
        try
        {
            string path = Path.Combine(contentRoot, "studio-deployment.json");
            if (File.Exists(path))
            {
                using var document = JsonDocument.Parse(File.ReadAllText(path));
                var root = document.RootElement;
                version = PreferConfigured(version, ReadString(root, "version"));
                buildDate = PreferConfigured(buildDate, ReadString(root, "builtAtUtc"));
                deployDate = PreferConfigured(deployDate, ReadString(root, "deployedAtUtc"));
            }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            // Older installations may have no metadata; never substitute process start time.
        }
        version = string.IsNullOrWhiteSpace(version)
            ? typeof(StudioDeploymentInfo).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion ?? "Unknown"
            : version.Trim();
        return new(version, ParseDate(configuration["Deployment:DeployedAtUtc"]) ?? ReadActivationDate(contentRoot) ?? ParseDate(deployDate), ParseDate(buildDate));
    }

    private static string? PreferConfigured(string? configured, string? releaseValue) =>
        string.IsNullOrWhiteSpace(configured) ? releaseValue : configured;

    private static string? ReadString(JsonElement root, string key) =>
        root.ValueKind == JsonValueKind.Object && root.TryGetProperty(key, out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString()
            : null;

    private static DateTimeOffset? ReadActivationDate(string contentRoot)
    {
        try
        {
            return ParseDate(File.ReadAllText(Path.Combine(contentRoot, "studio-activated-at.utc")));
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    private static DateTimeOffset? ParseDate(string? date) =>
        DateTimeOffset.TryParse(date, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var parsed)
            ? parsed.ToUniversalTime()
            : null;
}
