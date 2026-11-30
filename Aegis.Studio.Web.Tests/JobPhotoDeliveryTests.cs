using Aegis.Studio.Web.Messaging;
using Microsoft.Extensions.Configuration;
using Xunit;

namespace Aegis.Studio.Web.Tests;

public sealed class JobPhotoDeliveryTests
{
    [Fact]
    public void PhotoEmailBudgetDefaultsToFifteenMegabytesAndIsConfigurable()
    {
        var configuration = new ConfigurationBuilder().AddInMemoryCollection().Build();
        Assert.Equal(15_000_000L, JobPhotoDelivery.EmailAttachmentLimit(configuration));
        configuration["PhotoDelivery:MaxEmailAttachmentMegabytes"] = "20";
        Assert.Equal(20_000_000L, JobPhotoDelivery.EmailAttachmentLimit(configuration));
    }

    [Theory]
    [InlineData("Full")]
    [InlineData("Compressed")]
    [InlineData("Proof")]
    public void AcceptsSupportedQuality(string quality)=>JobPhotoDelivery.ValidateQuality(quality);

    [Fact]
    public void RejectsUnknownQualityAndUnsafeGalleryOrigins()
    {
        Assert.Throws<ArgumentException>(()=>JobPhotoDelivery.ValidateQuality("OriginalRaw"));
        Assert.Throws<ArgumentException>(()=>JobPhotoDelivery.GalleryUrl("http://example.test"));
        Assert.Throws<ArgumentException>(()=>JobPhotoDelivery.GalleryUrl("https://example.test/private"));
        Assert.Equal("https://example.test/#galleries",JobPhotoDelivery.GalleryUrl("https://example.test/"));
    }

    [Theory]
    [InlineData("Email")]
    [InlineData("Link")]
    public void FileDeliveryAcceptsUpToTenDistinctVersions(string method)
    {
        var versions = Enumerable.Range(0, 11).Select(_ => Guid.NewGuid()).ToArray();
        JobPhotoDelivery.ValidateSelection(versions[..1], method);
        JobPhotoDelivery.ValidateSelection(versions[..10], method);
        Assert.Throws<ArgumentException>(() => JobPhotoDelivery.ValidateSelection(versions, method));
    }

    [Theory]
    [InlineData("Gallery")]
    [InlineData("WhatsApp")]
    public void GallerySharingAcceptsMoreThanTenDistinctVersions(string method)
    {
        var versions = Enumerable.Range(0, 10_001).Select(_ => Guid.NewGuid()).ToArray();
        JobPhotoDelivery.ValidateSelection(versions[..11], method);
        JobPhotoDelivery.ValidateSelection(versions[..10_000], method);
        Assert.Throws<ArgumentException>(() => JobPhotoDelivery.ValidateSelection(versions, method));
    }

    [Theory]
    [InlineData("Email")]
    [InlineData("Link")]
    [InlineData("Gallery")]
    [InlineData("WhatsApp")]
    public void RejectsMissingEmptyOrDuplicateSelection(string method)
    {
        Guid id = Guid.NewGuid();
        Assert.Throws<ArgumentException>(() => JobPhotoDelivery.ValidateSelection(null, method));
        Assert.Throws<ArgumentException>(() => JobPhotoDelivery.ValidateSelection([], method));
        Assert.Throws<ArgumentException>(() => JobPhotoDelivery.ValidateSelection([Guid.Empty], method));
        Assert.Throws<ArgumentException>(() => JobPhotoDelivery.ValidateSelection([id, id], method));
    }
}
