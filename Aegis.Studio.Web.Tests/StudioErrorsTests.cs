using System.Net;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using Aegis.Studio.Web.FrontDesk;
using Aegis.Studio.Web.Intake;
using Aegis.Studio.Web.Operations;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Aegis.Studio.Web.Tests;

public sealed class StudioErrorsTests
{
    [Theory]
    [InlineData(HttpStatusCode.NotFound, "gallery_reference_version", true, false)]
    [InlineData(HttpStatusCode.Unauthorized, "gallery_integration_access", true, false)]
    [InlineData(HttpStatusCode.ServiceUnavailable, "gallery_reference_unreachable", false, true)]
    public async Task PreviewExplainsReferenceFailuresWithoutForwardingUpstreamText(
        HttpStatusCode upstream, string code, bool adminNeeded, bool retryable)
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string,string?>
        {
            ["PublicSite:BaseUrl"]="https://reference.example.test/",
            ["PublicSite:IntegrationToken"]="test-gallery-publisher-at-least-32-characters"
        }).Build();
        using var site = new PublicSiteClient(config,new Reply(upstream,
            """{"code":"not_found","message":"Internal detail from the upstream service"}"""));
        var error = await Assert.ThrowsAsync<PublicSiteResponseException>(() =>
            FrontDeskClientGalleries.WebsiteStatus(site,Guid.NewGuid(),[Guid.NewGuid()],CancellationToken.None));
        var problem = GalleryProblems.ForReferenceFailure(error,config,"Studio could not open the gallery preview.");
        Assert.Equal(code,problem.Code);
        Assert.Equal(adminNeeded,problem.AdministratorRequired);
        Assert.Equal(retryable,problem.Retryable);
        Assert.DoesNotContain("Internal detail",problem.Error);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task SystemErrorsExposeAReferenceAndOnlyAdministratorsReceiveDiagnostics(bool admin)
    {
        using var services = new ServiceCollection().AddLogging().BuildServiceProvider();
        await using var output = new MemoryStream();
        var identity = new ClaimsIdentity(admin ? [new Claim(ClaimTypes.Role,"Administrator")] : [],"Test");
        var context = new DefaultHttpContext { TraceIdentifier="preview-test-reference",
            RequestServices=services, User=new ClaimsPrincipal(identity) };
        context.Response.Body=output;

        await StudioError.Unexpected(new InvalidOperationException("Private connection information")).ExecuteAsync(context);

        Assert.Equal(500,context.Response.StatusCode);
        Assert.StartsWith("application/problem+json",context.Response.ContentType);
        string body=Encoding.UTF8.GetString(output.ToArray());
        Assert.DoesNotContain("Private connection information",body);
        using var json=JsonDocument.Parse(body);
        Assert.Equal("preview-test-reference",json.RootElement.GetProperty("referenceId").GetString());
        Assert.Equal(admin ? JsonValueKind.Object : JsonValueKind.Null,json.RootElement.GetProperty("diagnostics").ValueKind);
    }

    private sealed class Reply(HttpStatusCode status,string body) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request,CancellationToken token) =>
            Task.FromResult(new HttpResponseMessage(status) { Content=new StringContent(body,Encoding.UTF8,"application/json") });
    }
}
