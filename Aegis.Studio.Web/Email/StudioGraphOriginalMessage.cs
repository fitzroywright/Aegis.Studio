using System.Net.Http.Headers;
using Common.Messaging;
using Common.Messaging.Channels.MicrosoftGraph;

namespace Aegis.Studio.Web.Email;

public sealed class StudioGraphOriginalMessage(HttpClient http, IConfiguration configuration,
    IChannelSecretResolver secrets, MicrosoftGraphEmailOptions options)
{
    public Task<string> GetTokenAsync(CancellationToken token) =>
        StudioGraphSentMessageVerifier.GetApplicationTokenAsync(http, configuration, secrets, token);

    public async Task<byte[]> ReadAsync(string providerMessageId, string bearer, CancellationToken token)
    {
        string mailbox = Uri.EscapeDataString(options.SenderUpn.Trim());
        string message = Uri.EscapeDataString(providerMessageId);
        using var request = new HttpRequestMessage(HttpMethod.Get, $"https://graph.microsoft.com/v1.0/users/{mailbox}/messages/{message}/$value");
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", bearer);
        using var response = await http.SendAsync(request, token);
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadAsByteArrayAsync(token);
    }
}
