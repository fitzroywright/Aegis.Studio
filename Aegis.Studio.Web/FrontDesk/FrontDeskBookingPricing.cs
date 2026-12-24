using System.Security.Cryptography;
using System.Text.Json;
using Aegis.Studio.Domain.Pricing;
using Aegis.Studio.Web.Finance;
using Aegis.Studio.Web.Pos;
using Npgsql;

namespace Aegis.Studio.Web.FrontDesk;

public sealed record BookingPriceItem(Guid CatalogItemId, int Quantity);
public sealed record BookingPricePreview(Guid WorkspaceId, decimal RequiredDeposit, BookingPriceItem[] Items);
public sealed record BookingPriceReview(BookingPriceItem[] Items, string Version);

internal sealed record ReviewedBookingPrice(PriceSnapshot Pricing, QuotationLine[] Lines, string Version);

internal static class FrontDeskBookingPricing
{
    internal static ReviewedBookingPrice Calculate(NpgsqlConnection connection,
        NpgsqlTransaction? transaction, Guid workspace, decimal deposit, BookingPriceItem[]? items)
    {
        if (items is not { Length: > 0 and <= 100 } ||
            items.Any(item => item is null || item.CatalogItemId == Guid.Empty || item.Quantity is < 1 or > 999) ||
            items.Select(item => item.CatalogItemId).Distinct().Count() != items.Length)
            throw new ArgumentException("Choose up to 100 distinct catalogue items with quantities from 1 to 999.");
        if (deposit < 0 || decimal.Round(deposit, 2) != deposit)
            throw new ArgumentException("Enter a nonnegative required deposit in JMD.");

        var now = DateTimeOffset.UtcNow;
        var configuration = PricingConfigurationStore.Get(connection, transaction);
        var catalogue = PosCatalogStore.GetAll(connection, transaction, true).ToDictionary(product => product.Id);
        var inputs = new List<PriceInput>();
        var lines = new List<QuotationLine>();
        foreach (var item in items.OrderBy(item => item.CatalogItemId))
        {
            if (catalogue.GetValueOrDefault(item.CatalogItemId) is not { IsActive: true } product)
                throw new ArgumentException("A selected catalogue item is unavailable.");
            inputs.Add(StudioPricing.CatalogueLine(configuration, catalogue, product, product.Id,
                null, item.Quantity, StudioPricing.BusinessDate(now), workspace));
            lines.Add(new(product.Id, product.Name, item.Quantity, LineKey: product.Id));
        }

        var pricing = PricingEngine.Calculate(inputs, [], "JMD", 2, now);
        if (pricing.Total > 999999999m || deposit > pricing.Total)
            throw new ArgumentException("The required deposit cannot exceed the booking total.");

        var reviewed = JsonSerializer.SerializeToUtf8Bytes(new
        {
            workspace, deposit, lines, pricing = pricing with { CalculatedAt = default }
        });
        return new(pricing, lines.ToArray(), Convert.ToHexString(SHA256.HashData(reviewed)));
    }
}
