using System.Security.Claims;
using System.Text;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Bookings;
using Aegis.Studio.Web.PublicApi;
using Common.Secrets;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Npgsql;
using Xunit;
namespace Aegis.Studio.Web.Tests;

public sealed class PublicV1SecurityTests
{
    [Fact]
    public async Task AdministratorCookieCannotSubstituteForAValidIntegrationSignature()
    {
        var configuration=new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string,string?>{{"BookingApi:Clients:website:V1Scopes:0","bookings.write"}}).Build();
        using var source=NpgsqlDataSource.Create("Host=localhost;Database=unused;Username=unused");
        var context=new DefaultHttpContext();context.Request.Method="POST";context.Request.Path="/api/public/v1/bookings";
        context.User=new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.Name,"administrator"),new Claim(ClaimTypes.Role,"Administrator")],"cookie"));
        context.Request.Headers["X-Studio-Client"]="website";context.Request.Headers["X-Studio-Timestamp"]=DateTimeOffset.UtcNow.ToUnixTimeSeconds().ToString();
        context.Request.Headers["X-Studio-Nonce"]="unique-nonce";context.Request.Headers["X-Studio-Signature"]=new string('0',64);
        var security=new PublicV1Security(configuration,new TestSecrets(),new StudioDatabase(source));
        var error=await Assert.ThrowsAsync<PublicApiException>(()=>security.Integration(context,"bookings.write",Encoding.UTF8.GetBytes("{}")));
        Assert.Equal(401,error.Status);
        error=await Assert.ThrowsAsync<PublicApiException>(()=>security.Integration(context,"bookings.read",[]));
        Assert.Equal(403,error.Status);
    }
    [StudioPostgresFact]
    public async Task DepositConfirmationRequiresSignedBodyScopeAndMatchingProvider()
    {
        using var fixture = new IntegratedWorkflowTests.WorkflowContext();
        var bookings = new Aegis.Studio.Web.FrontDesk.FrontDeskBookingRequestStore(fixture.Database);
        var booking = bookings.Create(new(fixture.Workspace, "Pilot Client", "client@example.test", "Portrait",
            DateOnly.FromDateTime(DateTime.UtcNow.AddDays(1)), 50m, "JMD", null), "cashier");
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string,string?>
        {
            ["BookingApi:Clients:website:V1Scopes:0"] = "payments.confirm",
            ["BookingApi:Clients:website:VerifiedPaymentProvider"] = "ExampleCardGateway"
        }).Build();
        const string original = """{"amount":30,"currency":"JMD","provider":"ExampleCardGateway","reference":"test-reference"}""";
        const string otherProvider = """{"amount":30,"currency":"JMD","provider":"AnotherGateway","reference":"test-reference"}""";
        const string excess = """{"amount":30,"currency":"JMD","provider":"ExampleCardGateway","reference":"second-reference"}""";

        async Task<int?> Submit(string body, string? signed)
        {
            var context = new DefaultHttpContext
            {
                User = new(new ClaimsIdentity([new Claim(ClaimTypes.Name,"administrator"),
                    new Claim(ClaimTypes.Role,"Administrator")],"cookie"))
            };
            var request = context.Request;
            request.Method = "POST";
            request.Path = $"/api/public/booking-requests/{booking.Id:D}/payment-confirmations";
            request.ContentType = "application/json";
            request.Body = new MemoryStream(Encoding.UTF8.GetBytes(body));
            if (signed is not null)
            {
                var timestamp = DateTimeOffset.UtcNow.ToUnixTimeSeconds().ToString();
                var nonce = Guid.NewGuid().ToString("N");
                request.Headers["X-Studio-Client"] = "website";
                request.Headers["X-Studio-Timestamp"] = timestamp;
                request.Headers["X-Studio-Nonce"] = nonce;
                request.Headers["X-Studio-Signature"] = PublicV1Signing.Sign("test-secret",
                    PublicV1Signing.Canonical(request.Method, request.Path, timestamp, nonce, Encoding.UTF8.GetBytes(signed), ""));
            }
            var result = await PublicBookingEndpoints.RecordDeposit(booking.Id, context, configuration, new TestSecrets(), fixture.Database);
            return Assert.IsAssignableFrom<IStatusCodeHttpResult>(result).StatusCode;
        }

        Assert.Equal(401, await Submit(original, null));
        Assert.Equal(401, await Submit(otherProvider, original));
        Assert.Equal(403, await Submit(otherProvider, otherProvider));
        Assert.Equal(200, await Submit(original, original));
        Assert.Equal(200, await Submit(original, original));
        Assert.Equal(400, await Submit(excess, excess));
        Assert.Equal(30m, bookings.Get(booking.Id)!.RecordedDeposit);
    }

    [Fact]
    public void WebhookRetriesUseFreshTimestampButStableEventIdentity()
    {
        const string payload="{\"schemaVersion\":1}";
        string first=PublicWebhookSigning.Sign("secret","1000","event",payload);
        Assert.NotEqual(first,PublicWebhookSigning.Sign("secret","1001","event",payload));
        Assert.NotEqual(first,PublicWebhookSigning.Sign("secret","1000","different",payload));
        Assert.Equal(TimeSpan.FromSeconds(15),PublicWebhookSigning.RetryDelay(1));
        Assert.Equal(TimeSpan.FromHours(1),PublicWebhookSigning.RetryDelay(100));
    }
    private sealed class TestSecrets:ISecretProvider
    {
        public Task<string?> GetAsync(string name,CancellationToken cancellationToken=default)=>Task.FromResult<string?>("test-secret");
        public Task<string> GetRequiredAsync(string name,CancellationToken cancellationToken=default)=>Task.FromResult("test-secret");
    }
}
