using Aegis.Studio.Web.Operations;
using Microsoft.Extensions.Configuration;
using Xunit;

namespace Aegis.Studio.Web.Tests;

public sealed class PublicSiteSyncStatusTests
{
    [StudioPostgresFact]
    public void ReportsSuccessfulExchangesByChannelForTheConfiguredOrigin()
    {
        using var fixture = new IntegratedWorkflowTests.WorkflowContext();
        PublicSiteSyncStatus.EnsureSchema(fixture.Database);
        var source = Website("https://studio-test.example/api/v1");
        var otherSource = Website("https://another.example/api/v1");
        PublicSiteSyncStatus.RecordSuccess(fixture.Database, source, "Website intake");
        PublicSiteSyncStatus.RecordSuccess(fixture.Database, source, "Booking catalog and availability");
        PublicSiteSyncStatus.RecordSuccess(fixture.Database, otherSource, "Gallery selection");

        var exchanges = PublicSiteSyncStatus.SuccessfulExchanges(fixture.Database, source);

        Assert.Equal(new[] { "Booking catalog and availability", "Website intake" }, exchanges.Keys.Order());
        Assert.All(exchanges.Values, time => Assert.Equal(DateTimeKind.Utc, time.Kind));
        Assert.Empty(PublicSiteSyncStatus.SuccessfulExchanges(fixture.Database, Website(null)));
    }

    private static IConfiguration Website(string? baseUrl) => new ConfigurationBuilder()
        .AddInMemoryCollection(new Dictionary<string, string?> { ["PublicSite:BaseUrl"] = baseUrl })
        .Build();
}
