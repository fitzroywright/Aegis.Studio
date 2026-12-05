using System.Net;
using System.Security.Cryptography;
using System.Text;
using Aegis.Studio.Web.GalleryCommerce;
using Common.Secrets;
using Microsoft.AspNetCore.Http;
using Xunit;

namespace Aegis.Studio.Web.Tests;

public sealed class GalleryPaymentsTests
{
    [Fact]
    public async Task Checkout_uses_Jamaica_sandbox_and_keeps_verification_credentials_off_the_form()
    {
        var gateway = Gateway(async request =>
        {
            Assert.Equal("https://jmsb.wipayfinancial.com/plugins/payments/request", request.RequestUri!.ToString());
            Assert.Equal(HttpMethod.Post, request.Method);
            Assert.False(request.Headers.Contains("X-WAPI-Key"));
            var form = await request.Content!.ReadAsStringAsync();
            Assert.Contains("country_code=JM", form);
            Assert.Contains("environment=sandbox", form);
            Assert.Contains("fee_structure=merchant_absorb", form);
            Assert.Contains("total=123.45", form);
            Assert.Contains("order_id=Order1", form);
            return Response("""{"transaction_id":"SB-123","url":"https://jmsb.wipayfinancial.com/checkout/payment?checkout=placeholder"}""");
        });
        var session = await gateway.Start("sandbox",
            new("Order1", 12345, "JMD", "customer@example.invalid", new("https://example.invalid/return")), default);
        Assert.Equal("SB-123", session.TransactionReference);
        Assert.Equal("jmsb.wipayfinancial.com", session.CheckoutUrl.Host);
    }

    [Theory]
    [InlineData("success", "Normal", "Captured")]
    [InlineData("failed", "Normal", "Declined")]
    [InlineData("success", "Refund Requested", "RefundPending")]
    [InlineData("success", "Refunded", "Refunded")]
    [InlineData("success", "Taken for Chargeback", "Restricted")]
    [InlineData("pending", "Transaction Processing", "Pending")]
    public async Task Merchant_retrieval_checks_snapshot(string status, string description, string expected)
    {
        var gateway = Gateway(request =>
        {
            Assert.Equal("https://jmsb.wipayfinancial.com/wapi/transactions/SB-123", request.RequestUri!.ToString());
            Assert.Equal("wapi_test_fixture", request.Headers.GetValues("X-WAPI-Key").Single());
            return Task.FromResult(Response($$"""
                {"data":{"transaction_id":"SB-123","order_id":"Order1","currency":"JMD",
                    "total":"123.45","status":"{{status}}","status_desc":"{{description}}" } }
                """));
        });
        var result = await gateway.Retrieve("sandbox", "SB-123", default);
        Assert.NotNull(result);
        Assert.Equal(("Order1", 12345L, "JMD", expected), (result.Reference, result.AmountMinor, result.Currency, result.State.ToString()));
    }

    [Fact]
    public async Task Sandbox_rejects_shared_account_and_live_mode_before_transport()
    {
        var gateway = Gateway(_ => throw new InvalidOperationException("Unexpected provider request."),
            new Secrets { Account = "1234567890" });
        var request = new GalleryPaymentRequest("Order1", 12345, "JMD", "customer@example.invalid",
            new("https://example.invalid/return"));
        await Assert.ThrowsAsync<GalleryPaymentUnavailableException>(() => gateway.Start("sandbox", request, default));
        await Assert.ThrowsAsync<GalleryPaymentUnavailableException>(() => gateway.Start("live", request, default));
    }

    [Fact]
    public async Task Validated_webhook_is_only_a_reconciliation_signal()
    {
        var gateway = Gateway(_ => throw new InvalidOperationException("Unexpected provider request."));
        var eventId = Guid.NewGuid().ToString("D");
        var bytes = Encoding.UTF8.GetBytes($$"""
            {"id":"{{eventId}}","api_family":"payments_api","event":"payment.success","data":{"order_id":"Order1","transaction_id":"SB-123","total":"0.01" } }
            """);
        var timestamp = DateTimeOffset.UtcNow.ToUnixTimeSeconds().ToString();
        var signature = Convert.ToHexString(HMACSHA256.HashData(Encoding.UTF8.GetBytes("fixture-webhook-key"),
            Encoding.UTF8.GetBytes(timestamp + "." + Encoding.UTF8.GetString(bytes))));
        var headers = new HeaderDictionary
        {
            ["X-WiPay-Webhook-Timestamp"] = timestamp, ["X-WiPay-Webhook-Version"] = "v1",
            ["X-WiPay-Webhook-Id"] = eventId, ["X-WiPay-Webhook-Event"] = "payment.success",
            ["X-WiPay-Webhook-Signature"] = "sha256=" + signature
        };
        Assert.Equal(new GalleryPaymentSignal(eventId, "payment.success", "Order1", "SB-123"),
            await gateway.VerifyWebhook("sandbox", headers, bytes, default));
        bytes[^2] ^= 1;
        Assert.Null(await gateway.VerifyWebhook("sandbox", headers, bytes, default));
        headers["X-WiPay-Webhook-Timestamp"] = "1";
        Assert.Null(await gateway.VerifyWebhook("sandbox", headers, bytes, default));
    }

    [Fact]
    public async Task Refund_posts_only_to_the_saved_sandbox_transaction()
    {
        var gateway = Gateway(request =>
        {
            Assert.Equal(HttpMethod.Post, request.Method);
            Assert.Equal("https://jmsb.wipayfinancial.com/wapi/transactions/SB-123/refund", request.RequestUri!.ToString());
            Assert.Equal("wapi_test_fixture", request.Headers.GetValues("X-WAPI-Key").Single());
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.Created));
        });
        await gateway.Refund("sandbox", "SB-123", default);
    }

    [Theory]
    [InlineData("payment.success", "Pending", false)]
    [InlineData("payment.success", "Captured", true)]
    [InlineData("payment.refunded", "Captured", false)]
    [InlineData("payment.refunded", "Refunded", true)]
    [InlineData("payment.failed", "Captured", true)]
    public void Webhook_acknowledgment_depends_on_the_provider_snapshot(string type, string state, bool confirmed)
        => Assert.Equal(confirmed, GalleryCommerceEndpoints.ConfirmsWebhook(type, Enum.Parse<GalleryPaymentState>(state)));

    private static WiPayGalleryGateway Gateway(Func<HttpRequestMessage, Task<HttpResponseMessage>> send, Secrets? secrets = null) =>
        new(new HttpClient(new Transport(send)), secrets ?? new Secrets(), TimeProvider.System);

    private static HttpResponseMessage Response(string json) =>
        new(HttpStatusCode.OK) { Content = new StringContent(json, Encoding.UTF8, "application/json") };

    private sealed class Transport(Func<HttpRequestMessage, Task<HttpResponseMessage>> send) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) => send(request);
    }

    private sealed class Secrets : ISecretProvider
    {
        public string Account { get; init; } = "1000000000";
        public Task<string?> GetAsync(string name, CancellationToken cancellationToken = default) => Task.FromResult<string?>(name switch
        {
            "GalleryCommerce:WiPay:Sandbox:WapiKey" => "wapi_test_fixture",
            "GalleryCommerce:WiPay:Sandbox:AccountNumber" => Account,
            "GalleryCommerce:WiPay:Sandbox:WebhookSigningSecret" => "fixture-webhook-key",
            _ => null
        });

        public async Task<string> GetRequiredAsync(string name, CancellationToken cancellationToken = default) =>
            (await GetAsync(name, cancellationToken))!;
    }
}
