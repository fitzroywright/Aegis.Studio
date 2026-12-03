using Aegis.Studio.Domain.Pricing;
using Xunit;

namespace Aegis.Studio.Domain.Tests;

public sealed class PricingEngineTests
{
    private static readonly DateTimeOffset At = new(2026, 10, 1, 0, 0, 0, TimeSpan.Zero);

    [Fact]
    public void MixedRatesAndTaxTreatmentReconcileAfterDiscounts()
    {
        var inclusive = new PriceInput(Guid.NewGuid(), 110m, 2, new(TaxTreatment.Taxable, 10m, true));
        var exclusive = new PriceInput(Guid.NewGuid(), 100m, 1, new(TaxTreatment.Taxable, 20m));
        var zeroRated = new PriceInput(Guid.NewGuid(), 50m, 1, new(TaxTreatment.ZeroRated));
        var exempt = new PriceInput(Guid.NewGuid(), 40m, 1, new(TaxTreatment.Exempt), false);
        var snapshot = PricingEngine.Calculate([inclusive, exclusive, zeroRated, exempt],
            [new(DiscountKind.Percentage, 10, [inclusive.LineId]), new(DiscountKind.FixedAmount, 34.80m)], "JMD", 2, At);

        Assert.Equal(410m, snapshot.Original);
        Assert.Equal(56.80m, snapshot.Discount);
        Assert.Equal(337m, snapshot.Net);
        Assert.Equal(34.20m, snapshot.Tax);
        Assert.Equal(371.20m, snapshot.Total);
        Assert.Equal(252m, snapshot.TaxableNet);
        Assert.Equal(85m, snapshot.NonTaxableNet);
        Assert.Equal(snapshot.Total, snapshot.Lines.Sum(x => x.Total));
    }

    [Fact]
    public void LargestRemainderAllocationUsesInputOrderToBreakTies()
    {
        var lines = Enumerable.Range(0, 3).Select(_ => new PriceInput(Guid.NewGuid(), 1m, 1, new(TaxTreatment.Exempt))).ToArray();
        var result = PricingEngine.Calculate(lines, [new(DiscountKind.FixedAmount, 1m)], "JMD", 2, At);
        Assert.Equal(new[] { .34m, .33m, .33m }, result.Lines.Select(l => l.Discount));
        Assert.Equal(2m, result.Total);
        var rounded = PricingEngine.Calculate([new(lines[0].LineId, 0.0005m, 1, new(TaxTreatment.Exempt))], [], "KWD", 3, At);
        Assert.Equal(.001m, rounded.Total);
    }

    [Fact]
    public void PackageAllocationAndRefundReconcileAcrossQuantityRefunds()
    {
        var tax = new TaxBasis(TaxTreatment.Taxable, 17.5m, true, RateName: "Original rate");
        var line = new PriceInput(Guid.NewGuid(), 13.33m, 3, new(TaxTreatment.Unrecorded),
            Components: [new(Guid.NewGuid(), 2, tax), new(Guid.NewGuid(), 1, new(TaxTreatment.Exempt, Inclusive: true))]);
        var priced = PricingEngine.Calculate([line], [new(DiscountKind.FixedAmount, .23m)], "JMD", 2, At).Lines.Single();
        Assert.Equal(39.99m, priced.Original);
        Assert.Equal(39.76m, priced.Total);
        var first = PricingEngine.Reverse(priced, 0, 1, 2);
        var rest = PricingEngine.Reverse(priced, 1, 2, 2);
        Assert.Equal(priced.Total, first.Sum(x => x.Total) + rest.Sum(x => x.Total));
        Assert.Equal(priced.Tax, first.Sum(x => x.TaxAmount) + rest.Sum(x => x.TaxAmount));
        Assert.Equal(priced.Discount, first.Sum(x => x.Discount) + rest.Sum(x => x.Discount));
        Assert.Equal(tax, first[0].Tax);
        Assert.Throws<ArgumentException>(() => PricingEngine.Reverse(priced, 2, 2, 2));
    }

    [Fact]
    public void InvalidDiscountsAreRejectedAndValidAmountsAreCapped()
    {
        var line = new PriceInput(Guid.NewGuid(), 20m, 1, new(TaxTreatment.Exempt));
        Assert.Throws<ArgumentException>(() => PricingEngine.Calculate([line], [new(DiscountKind.Percentage, 101)], "JMD", 2, At));
        Assert.Throws<ArgumentException>(() => PricingEngine.Calculate([line], [new(DiscountKind.FixedAmount, 1, MinimumPurchase: 25)], "JMD", 2, At));
        Assert.Equal(18m, PricingEngine.Calculate([line], [new(DiscountKind.Percentage, 50, Maximum: 2)], "JMD", 2, At).Total);
        Assert.Equal(0m, PricingEngine.Calculate([line], [new(DiscountKind.FixedAmount, 100)], "JMD", 2, At).Total);
    }
}
