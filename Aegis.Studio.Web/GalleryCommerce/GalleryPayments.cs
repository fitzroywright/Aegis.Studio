using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Mail;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Common.Secrets;

namespace Aegis.Studio.Web.GalleryCommerce;

internal enum GalleryPaymentState { Pending, Captured, Declined, RefundPending, Refunded, Restricted }

internal sealed record GalleryGatewaySelection(string Provider, string Mode)
{
    public static readonly GalleryGatewaySelection Disabled = new("disabled", "sandbox");
}

internal sealed record GalleryPaymentRequest(string Reference, long AmountMinor, string Currency,
    string CustomerEmail, Uri ReturnUrl);

internal sealed record GalleryHostedPayment(string TransactionReference, Uri CheckoutUrl);

internal sealed record GalleryPaymentObservation(string Reference, string TransactionReference, long AmountMinor,
    string Currency, GalleryPaymentState State);

internal sealed record GalleryPaymentSignal(string EventId, string EventType, string Reference, string TransactionReference);

internal interface IGalleryPaymentGateway
{
    string Name { get; }
    bool SupportsRefunds => false;
    Task<GalleryHostedPayment> Start(string mode, GalleryPaymentRequest payment, CancellationToken cancellationToken);
    Task<GalleryPaymentObservation?> Retrieve(string mode, string reference, CancellationToken cancellationToken);
    Task Refund(string mode, string reference, CancellationToken cancellationToken);
}

internal sealed class GalleryPaymentUnavailableException(string message = "The gallery payment provider is temporarily unavailable.")
    : Exception(message);

internal sealed class WiPayGalleryGateway(HttpClient http, ISecretProvider secrets, TimeProvider time) : IGalleryPaymentGateway
{
    internal const string Provider = "wipay-jamaica";
    internal const string Sandbox = "sandbox";
    private const string SandboxHost = "jmsb.wipayfinancial.com";
    private const string SecretPrefix = "GalleryCommerce:WiPay:Sandbox:";
    public string Name => Provider;
    public bool SupportsRefunds => true;

    public async Task<GalleryHostedPayment> Start(string mode, GalleryPaymentRequest payment, CancellationToken cancellationToken)
    {
        RequireSandbox(mode);
        var account = await Secret("AccountNumber", cancellationToken);
        // The provider's shared demonstration account does not support merchant-owned transaction lookup.
        if (account == "1234567890" || account.Length > 24 || account.Any(character => !char.IsAsciiDigit(character)))
            throw new GalleryPaymentUnavailableException("A merchant-scoped WiPay sandbox account is required.");
        _ = await WapiKey(cancellationToken);
        if (payment.Currency != "JMD" || payment.AmountMinor <= 0 ||
            payment.CustomerEmail.Length > 50 || !MailAddress.TryCreate(payment.CustomerEmail, out var email) ||
            email.Address != payment.CustomerEmail || payment.ReturnUrl.Scheme != Uri.UriSchemeHttps ||
            payment.ReturnUrl.AbsoluteUri.Length > 255)
            throw new ArgumentException("WiPay Jamaica requires a positive JMD total, a valid email and an HTTPS return URL.");

        using var request = new HttpRequestMessage(HttpMethod.Post, Endpoint("/plugins/payments/request"))
        {
            Content = new FormUrlEncodedContent(new Dictionary<string, string>
            {
                ["account_number"] = account, ["country_code"] = "JM", ["currency"] = payment.Currency,
                ["environment"] = Sandbox, ["fee_structure"] = "merchant_absorb", ["method"] = "credit_card_co",
                ["order_id"] = payment.Reference, ["origin"] = "Bryans-Gallery", ["response_url"] = payment.ReturnUrl.AbsoluteUri,
                ["total"] = (payment.AmountMinor / 100m).ToString("0.00", CultureInfo.InvariantCulture), ["email"] = email.Address
            })
        };
        using var response = await Send(request, cancellationToken);
        using var document = await Read(response, cancellationToken);
        var root = document.RootElement;
        var transaction = String(root, "transaction_id");
        if (!ValidTransaction(transaction) || !Uri.TryCreate(String(root, "url"), UriKind.Absolute, out var checkout) ||
            !TrustedCheckout(checkout))
            throw new GalleryPaymentUnavailableException();
        return new(transaction!, checkout);
    }

    public async Task<GalleryPaymentObservation?> Retrieve(string mode, string reference, CancellationToken cancellationToken)
    {
        RequireSandbox(mode);
        using var request = await WapiRequest(HttpMethod.Get, reference, "", cancellationToken);
        using var response = await Send(request, cancellationToken, allowNotFound: true);
        if (response.StatusCode == HttpStatusCode.NotFound)
            return null;

        using var document = await Read(response, cancellationToken);
        if (!document.RootElement.TryGetProperty("data", out var data) ||
            String(data, "transaction_id") != reference || string.IsNullOrWhiteSpace(String(data, "order_id")) ||
            String(data, "currency") is not { Length: 3 } currency ||
            !decimal.TryParse(String(data, "total"), NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out decimal total) ||
            total <= 0 || total > long.MaxValue / 100m || decimal.Truncate(total * 100) != total * 100)
            throw new GalleryPaymentUnavailableException();
        var state = State(String(data, "status"), String(data, "status_desc"));
        return new(String(data, "order_id")!, reference, (long)(total * 100), currency, state);
    }

    public async Task Refund(string mode, string reference, CancellationToken cancellationToken)
    {
        RequireSandbox(mode);
        using var request = await WapiRequest(HttpMethod.Post, reference, "/refund", cancellationToken);
        using var response = await Send(request, cancellationToken);
        if (response.StatusCode != HttpStatusCode.Created)
            throw new GalleryPaymentUnavailableException();
    }

    internal async Task<GalleryPaymentSignal?> VerifyWebhook(string mode, IHeaderDictionary headers,
        byte[] body, CancellationToken cancellationToken)
    {
        RequireSandbox(mode);
        if (headers["X-WiPay-Webhook-Version"] != "v1" ||
            !long.TryParse(headers["X-WiPay-Webhook-Timestamp"], NumberStyles.None, CultureInfo.InvariantCulture, out long timestamp) ||
            timestamp < time.GetUtcNow().ToUnixTimeSeconds() - 300 || timestamp > time.GetUtcNow().ToUnixTimeSeconds() + 300)
            return null;
        var signature = headers["X-WiPay-Webhook-Signature"].ToString();
        if (signature.Length != 71 || !signature.StartsWith("sha256=", StringComparison.Ordinal))
            return null;
        byte[] supplied;
        try { supplied = Convert.FromHexString(signature[7..]); }
        catch (FormatException) { return null; }

        var key = await Secret("WebhookSigningSecret", cancellationToken);
        byte[] prefix = Encoding.ASCII.GetBytes(headers["X-WiPay-Webhook-Timestamp"].ToString() + ".");
        var input = new byte[prefix.Length + body.Length];
        prefix.CopyTo(input, 0);
        body.CopyTo(input, prefix.Length);
        if (!CryptographicOperations.FixedTimeEquals(supplied, HMACSHA256.HashData(Encoding.UTF8.GetBytes(key), input)))
            return null;

        using var document = JsonDocument.Parse(body);
        var root = document.RootElement;
        var eventId = String(root, "id");
        var eventType = String(root, "event");
        if (!Guid.TryParse(eventId, out _) || eventId != headers["X-WiPay-Webhook-Id"].ToString() ||
            String(root, "api_family") != "payments_api" || eventType is not { Length: > 8 and <= 64 } ||
            !eventType.StartsWith("payment.", StringComparison.Ordinal) || eventType != headers["X-WiPay-Webhook-Event"].ToString() ||
            !root.TryGetProperty("data", out var data) || !ValidTransaction(String(data, "transaction_id")) ||
            String(data, "order_id") is not { Length: > 0 and <= 32 } reference)
            return null;
        return new(eventId!, eventType, reference, String(data, "transaction_id")!);
    }

    private static GalleryPaymentState State(string? status, string? description)
    {
        if (string.Equals(description, "Refunded", StringComparison.OrdinalIgnoreCase))
            return GalleryPaymentState.Refunded;
        if (string.Equals(description, "Refund Requested", StringComparison.OrdinalIgnoreCase))
            return GalleryPaymentState.RefundPending;
        if (!string.Equals(description, "Normal", StringComparison.OrdinalIgnoreCase))
            return status is "pending" or "incomplete" or "error" ? GalleryPaymentState.Pending : GalleryPaymentState.Restricted;
        return status switch
        {
            "success" => GalleryPaymentState.Captured,
            "failed" => GalleryPaymentState.Declined,
            _ => GalleryPaymentState.Pending
        };
    }

    private static void RequireSandbox(string mode)
    {
        if (mode != Sandbox)
            throw new GalleryPaymentUnavailableException("Live gallery payments are disabled.");
    }

    private async Task<HttpRequestMessage> WapiRequest(HttpMethod method, string reference, string suffix, CancellationToken cancellationToken)
    {
        if (!ValidTransaction(reference))
            throw new ArgumentException("Invalid payment reference.");
        var key = await WapiKey(cancellationToken);
        var request = new HttpRequestMessage(method, Endpoint("/wapi/transactions/" + Uri.EscapeDataString(reference) + suffix));
        request.Headers.Add("X-WAPI-Key", key);
        return request;
    }

    private async Task<string> WapiKey(CancellationToken cancellationToken)
    {
        var key = await Secret("WapiKey", cancellationToken);
        if (!key.StartsWith("wapi_test_", StringComparison.Ordinal))
            throw new GalleryPaymentUnavailableException("An environment-matched WiPay sandbox WAPI key is required.");
        return key;
    }

    private async Task<string> Secret(string name, CancellationToken cancellationToken)
    {
        var value = await secrets.GetAsync(SecretPrefix + name, cancellationToken);
        return !string.IsNullOrWhiteSpace(value) ? value : throw new GalleryPaymentUnavailableException();
    }

    private async Task<HttpResponseMessage> Send(HttpRequestMessage request, CancellationToken cancellationToken, bool allowNotFound = false)
    {
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        try
        {
            var response = await http.SendAsync(request, cancellationToken);
            if (response.IsSuccessStatusCode || (allowNotFound && response.StatusCode == HttpStatusCode.NotFound))
                return response;
            response.Dispose();
        }
        catch (HttpRequestException) { }
        catch (TaskCanceledException) when (!cancellationToken.IsCancellationRequested) { }
        throw new GalleryPaymentUnavailableException();
    }

    private static async Task<JsonDocument> Read(HttpResponseMessage response, CancellationToken cancellationToken)
    {
        try { return JsonDocument.Parse(await response.Content.ReadAsByteArrayAsync(cancellationToken)); }
        catch (JsonException) { throw new GalleryPaymentUnavailableException(); }
    }

    private static Uri Endpoint(string path) => new("https://" + SandboxHost + path);
    private static bool TrustedCheckout(Uri uri) => uri.Scheme == Uri.UriSchemeHttps &&
        uri.IsDefaultPort && uri.UserInfo.Length == 0 && uri.Fragment.Length == 0 &&
        (uri.Host == SandboxHost || uri.Host == "jm.wipayfinancial.com") &&
        uri.AbsolutePath.StartsWith("/checkout/", StringComparison.Ordinal);
    private static bool ValidTransaction(string? value) => value is { Length: > 0 and <= 100 } &&
        value.All(character => char.IsAsciiLetterOrDigit(character) || character is '-' or '_');
    private static string? String(JsonElement value, string property) =>
        value.ValueKind == JsonValueKind.Object && value.TryGetProperty(property, out var result) &&
        result.ValueKind == JsonValueKind.String ? result.GetString() : null;
}
