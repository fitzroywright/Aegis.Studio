using Aegis.Studio.Web.Operations;
using Xunit;

namespace Aegis.Studio.Web.Tests;

public sealed class SensitiveRouteAuthorizationTests
{
    [Theory]
    [InlineData("GET", "/api/security/global-role-me", false)]
    [InlineData("POST", "/api/security/global-role-me", true)]
    [InlineData("GET", "/api/security/global-role-me/other", true)]
    [InlineData("GET", "/api/security/global-roles", true)]
    [InlineData("PUT", "/api/security/global-roles/some-role/members/some-user", true)]
    public void OnlyTheCallersRoleLookupIsAvailableToStaff(string method, string path, bool requiresAdministrator)
    {
        Assert.Equal(requiresAdministrator, WorkspaceAuthorizationMiddleware.RequiresGlobalAdministrator(path, method));
    }

    [Theory]
    [InlineData("GET", null, "ViewPosTransactions")]
    [InlineData("POST", "complete", "UsePos")]
    [InlineData("POST", "void", "RefundVoidPos")]
    [InlineData("POST", "refunds", "UsePos")]
    public void PosOperationsMapToExplicitPermissions(string method, string? operation, string expected)
    {
        Assert.Equal(expected, SensitiveRouteAuthorization.RequiredPosPermission(method, operation));
    }

    [Fact]
    public void SalePathParserExtractsSaleAndOperation()
    {
        Guid id = Guid.NewGuid();
        Assert.True(SensitiveRouteAuthorization.TryParsePosSalePath($"/api/pos/sales/{id}/complete", out Guid parsed, out string? operation));
        Assert.Equal(id, parsed);
        Assert.Equal("complete", operation);
    }

    [Fact]
    public void BookingPathParserExtractsBookingAndOperation()
    {
        Guid id = Guid.NewGuid();
        Assert.True(SensitiveRouteAuthorization.TryParseBookingPath($"/api/bookings/{id}/status", out Guid parsed, out string? operation));
        Assert.Equal(id, parsed);
        Assert.Equal("status", operation);
    }

    [Fact]
    public void BookingPaymentPathParserExtractsOperation()
    {
        Guid id = Guid.NewGuid();
        Assert.True(SensitiveRouteAuthorization.TryParseBookingPath($"/api/bookings/{id}/payment-confirmations", out Guid parsed, out string? operation));
        Assert.Equal(id, parsed);
        Assert.Equal("payment-confirmations", operation);
    }

    [Theory]
    [InlineData("/api/jobs/123")]
    [InlineData("/api/pos/catalog")]
    [InlineData("/api/pos/sales/not-a-guid")]
    public void NonSalePathsAreRejectedByParser(string path)
    {
        Assert.False(SensitiveRouteAuthorization.TryParsePosSalePath(path, out _, out _));
    }

    [Theory]
    [InlineData("/api/bookings")]
    [InlineData("/api/bookings/not-a-guid")]
    [InlineData("/api/jobs/123")]
    public void NonSpecificBookingPathsAreRejectedByParser(string path)
    {
        Assert.False(SensitiveRouteAuthorization.TryParseBookingPath(path, out _, out _));
    }
}
