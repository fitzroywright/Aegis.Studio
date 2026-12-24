using Aegis.Studio.Web.Operations;
using Microsoft.Extensions.Configuration;
using Xunit;

namespace Aegis.Studio.Web.Tests;

public sealed class StudioDeploymentInfoTests : IDisposable
{
    private readonly DirectoryInfo release = Directory.CreateTempSubdirectory();

    [Fact]
    public void ReadsBuildMetadataAndSeparateActivationTime()
    {
        File.WriteAllText(Path.Combine(release.FullName, "studio-deployment.json"),
            """{"version":"1.3.15.2","builtAtUtc":"2026-12-10T20:01:30Z","deployedAtUtc":"2026-12-10T20:03:00Z"}""");
        File.WriteAllText(Path.Combine(release.FullName, "studio-activated-at.utc"), "2026-12-10T20:04:00Z\n");

        var info = StudioDeploymentInfo.Read(new ConfigurationBuilder().Build(), release.FullName);

        Assert.Equal("1.3.15.2", info.Version);
        Assert.Equal(new DateTimeOffset(2026, 12, 10, 20, 1, 30, TimeSpan.Zero), info.BuiltAtUtc);
        Assert.Equal(new DateTimeOffset(2026, 12, 10, 20, 4, 0, TimeSpan.Zero), info.DeployedAtUtc);
    }

    [Fact]
    public void RetainsLegacyDeploymentDateWithoutInventingBuildDate()
    {
        File.WriteAllText(Path.Combine(release.FullName, "studio-deployment.json"),
            """{"version":"1.0.0","deployedAtUtc":"2026-12-10T20:03:00Z"}""");

        var info = StudioDeploymentInfo.Read(new ConfigurationBuilder().Build(), release.FullName);

        Assert.Equal(new DateTimeOffset(2026, 12, 10, 20, 3, 0, TimeSpan.Zero), info.DeployedAtUtc);
        Assert.Null(info.BuiltAtUtc);
    }

    public void Dispose() => release.Delete(recursive: true);
}
