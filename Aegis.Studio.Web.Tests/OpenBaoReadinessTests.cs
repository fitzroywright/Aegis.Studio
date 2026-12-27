using System.Net;
using System.Net.Http.Json;
using Aegis.Studio.Web.Operations;
using Microsoft.Extensions.Configuration;
using Xunit;

namespace Aegis.Studio.Web.Tests;

public sealed class OpenBaoReadinessTests
{
    [Theory]
    [InlineData(200, true, false, true)]
    [InlineData(200, true, true, false)]
    [InlineData(200, false, false, false)]
    [InlineData(503, true, true, false)]
    public async Task ChecksConfiguredOpenBaoWithoutSendingCredentials(int code, bool initialized, bool sealedValue, bool ready)
    {
        IConfiguration configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["CommonSecrets:ProviderOrder:0"] = "LabBao",
            ["CommonSecrets:Providers:LabBao:Type"] = "OpenBao",
            ["CommonSecrets:Providers:LabBao:Settings:Enabled"] = "true",
            ["CommonSecrets:Providers:LabBao:Settings:Address"] = "https://secrets.example.test/"
        }).Build();
        using var client = new HttpClient(new HealthHandler(request =>
        {
            Assert.Equal("https://secrets.example.test/v1/sys/health?standbyok=true", request.RequestUri?.AbsoluteUri);
            Assert.False(request.Headers.Contains("X-Vault-Token"));
            Assert.Null(request.Headers.Authorization);
            return new HttpResponseMessage((HttpStatusCode)code)
            {
                Content = JsonContent.Create(new { initialized, @sealed = sealedValue })
            };
        }));

        Assert.Equal(ready, Assert.Single(await OpenBaoReadiness.CheckAsync(configuration, CancellationToken.None, client)).Passed);
    }

    private sealed class HealthHandler(Func<HttpRequestMessage, HttpResponseMessage> respond) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            => Task.FromResult(respond(request));
    }
}
