using System.Net.Http.Json;
using Common.Secrets;

namespace Aegis.Studio.Web.Operations;

internal static class OpenBaoReadiness
{
    private static readonly HttpClient Client = new(new HttpClientHandler { AllowAutoRedirect = false })
    {
        Timeout = TimeSpan.FromSeconds(3)
    };

    internal static async Task<IReadOnlyList<ProductionReadinessCheck>> CheckAsync(
        IConfiguration configuration, CancellationToken token, HttpClient? client = null)
    {
        var providers = SecretProviderConfiguration.ReadProviders(configuration);
        string[]? order = configuration.GetSection("CommonSecrets:ProviderOrder").Get<string[]>();
        var checks = new List<ProductionReadinessCheck>();
        foreach (var provider in providers.Values.Where(provider =>
                     provider.Type.Equals("OpenBao", StringComparison.OrdinalIgnoreCase) &&
                     provider.Settings.GetValue<bool>("Enabled") &&
                     (order is null || order.Contains(provider.Name, StringComparer.OrdinalIgnoreCase))))
        {
            string name = "OpenBao (" + provider.Name + ")";
            bool httpsRequired = provider.Settings.GetValue("RequireHttps", true);
            if (!Uri.TryCreate(provider.Settings["Address"], UriKind.Absolute, out var address) ||
                (address.Scheme != Uri.UriSchemeHttps && (httpsRequired || address.Scheme != Uri.UriSchemeHttp)) ||
                address.UserInfo.Length != 0 || address.Query.Length != 0 || address.Fragment.Length != 0)
            {
                checks.Add(new(name, false, "The OpenBao endpoint is invalid."));
                continue;
            }

            bool available;
            try
            {
                using var response = await (client ?? Client).GetAsync(
                    new Uri(address.AbsoluteUri.TrimEnd('/') + "/v1/sys/health?standbyok=true"), token);
                var health = response.IsSuccessStatusCode
                    ? await response.Content.ReadFromJsonAsync<SealStatus>(cancellationToken: token) : null;
                available = health is { Initialized: true, Sealed: false };
            }
            catch (Exception error) when (!token.IsCancellationRequested &&
                error is HttpRequestException or OperationCanceledException or System.Text.Json.JsonException or NotSupportedException)
            {
                available = false;
            }
            checks.Add(new(name, available, available ? "OpenBao is initialized and unsealed." : "OpenBao is unavailable or sealed."));
        }
        return checks;
    }

    private sealed record SealStatus(bool? Initialized, bool? Sealed);
}
