using Aegis.Studio.Web.PublicApi;
using Xunit;

namespace Aegis.Studio.Web.Tests;

public sealed class PublicWebhookSigningTests
{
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
}
