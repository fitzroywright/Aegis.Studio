namespace Aegis.Studio.Domain.Pricing;

public enum TaxTreatment { Unrecorded, Taxable, ZeroRated, Exempt, OutsideScope }
public enum DiscountKind { Percentage, FixedAmount }

public sealed record TaxBasis(TaxTreatment Treatment, decimal Rate = 0, bool Inclusive = false,
    Guid? CategoryId = null, string? CategoryName = null, Guid? RateId = null, string? RateName = null);

public sealed record PriceComponent(Guid ItemId, decimal Weight, TaxBasis Tax);

public sealed record PriceInput(Guid LineId, decimal UnitPrice, int Quantity, TaxBasis Tax,
    bool DiscountEligible = true, IReadOnlyList<PriceComponent>? Components = null);

public sealed record DiscountInput(DiscountKind Kind, decimal Value, IReadOnlyCollection<Guid>? EligibleLines = null,
    Guid? RuleId = null, string? Description = null, decimal? Maximum = null, decimal MinimumPurchase = 0,
    string? Reason = null, string? AppliedBy = null, string? ApprovedBy = null, Guid? ApprovalId = null, string? Source = null, string? CouponCode = null, bool? LineLevel = null);

public sealed record AppliedDiscount(DiscountInput Input, decimal Amount);

public sealed record ComponentPrice(Guid? ItemId, TaxBasis Tax, decimal Original, decimal Discount, decimal Net, decimal TaxAmount)
{
    public decimal Total => Net + TaxAmount;
}

public sealed record PricedLine(Guid LineId, decimal UnitPrice, int Quantity, IReadOnlyList<ComponentPrice> Components,
    IReadOnlyList<AppliedDiscount> Discounts)
{
    public decimal Original => Components.Sum(x => x.Original);
    public decimal Discount => Components.Sum(x => x.Discount);
    public decimal Net => Components.Sum(x => x.Net);
    public decimal Tax => Components.Sum(x => x.TaxAmount);
    public decimal Total => Net + Tax;
}

public sealed record TaxBreakdown(TaxBasis Tax, decimal Net, decimal TaxAmount);

public sealed record PriceSnapshot(string Currency, int Precision, DateTimeOffset CalculatedAt,
    IReadOnlyList<PricedLine> Lines)
{
    public decimal Original => Lines.Sum(x => x.Original);
    public decimal Discount => Lines.Sum(x => x.Discount);
    public decimal Net => Lines.Sum(x => x.Net);
    public decimal Tax => Lines.Sum(x => x.Tax);
    public decimal Total => Net + Tax;
    public decimal TaxableNet => Lines.SelectMany(x => x.Components).Where(x => x.Tax.Treatment == TaxTreatment.Taxable).Sum(x => x.Net);
    public decimal NonTaxableNet => Lines.SelectMany(x => x.Components)
        .Where(x => x.Tax.Treatment is TaxTreatment.ZeroRated or TaxTreatment.Exempt or TaxTreatment.OutsideScope).Sum(x => x.Net);
    public decimal UnrecordedNet => Lines.SelectMany(x => x.Components).Where(x => x.Tax.Treatment == TaxTreatment.Unrecorded).Sum(x => x.Net);
    public IReadOnlyList<TaxBreakdown> TaxBreakdown => Lines.SelectMany(x => x.Components).GroupBy(x => x.Tax)
        .Select(g => new TaxBreakdown(g.Key, g.Sum(x => x.Net), g.Sum(x => x.TaxAmount))).ToArray();
}

public static class PricingEngine
{
    public static PriceSnapshot Calculate(IReadOnlyList<PriceInput> lines, IReadOnlyList<DiscountInput> discounts,
        string currency, int precision, DateTimeOffset calculatedAt)
    {
        if (precision is < 0 or > 6 || currency is not { Length: 3 } || currency.Any(c => c is < 'A' or > 'Z'))
            throw new ArgumentException("Supply currency as a three-letter code and precision between zero and six.");
        if (lines.Count == 0 || lines.Select(x => x.LineId).Distinct().Count() != lines.Count)
            throw new ArgumentException("Supply at least one uniquely identified price line.");
        foreach (var line in lines)
        {
            if (line.LineId == Guid.Empty || line.UnitPrice < 0 || line.Quantity <= 0)
                throw new ArgumentException("Price lines require an identifier, nonnegative unit price and positive quantity.");
            ValidateTax(line.Tax);
            if (line.Components is null) continue;
            if (line.Components.Count == 0 || line.Components.Any(c => c.ItemId == Guid.Empty || c.Weight < 0))
                throw new ArgumentException("Supply valid package components and allocation weights.");
            foreach (var component in line.Components) ValidateTax(component.Tax);
        }

        var original = lines.Select(line => Round(line.UnitPrice * line.Quantity, precision)).ToArray();
        var remaining = original.ToArray();
        var applied = lines.Select(_ => new List<AppliedDiscount>()).ToArray();
        foreach (var discount in discounts)
        {
            if (!Enum.IsDefined(discount.Kind) || discount.Value <= 0 || discount.Maximum < 0 ||
                discount.MinimumPurchase < 0 || (discount.Kind == DiscountKind.Percentage && discount.Value > 100))
                throw new ArgumentException("Invalid discount value or limit.");
            var weights = lines.Select((line, i) => line.DiscountEligible &&
                (discount.EligibleLines is null || discount.EligibleLines.Contains(line.LineId)) ? remaining[i] : 0).ToArray();
            var eligible = weights.Sum();
            if (eligible <= 0 || eligible < discount.MinimumPurchase)
                throw new ArgumentException("The selection does not meet the discount purchase requirements.");
            var amount = discount.Kind == DiscountKind.Percentage ? eligible * discount.Value / 100m : discount.Value;
            amount = Math.Min(eligible, Round(amount, precision));
            if (discount.Maximum is decimal maximum)
            {
                var roundedMaximum = Round(maximum, precision);
                if (roundedMaximum > maximum) roundedMaximum -= MinorUnit(precision);
                amount = Math.Min(amount, roundedMaximum);
            }
            var allocations = Allocate(amount, weights, precision);
            for (int i = 0; i < lines.Count; i++)
            {
                if (allocations[i] == 0) continue;
                remaining[i] -= allocations[i];
                applied[i].Add(new(discount, allocations[i]));
            }
        }

        PricedLine[] result = lines.Select((line, i) => Price(line, original[i], remaining[i], applied[i], precision)).ToArray();
        return new(currency, precision, calculatedAt.ToUniversalTime(), result);
    }

    private static PricedLine Price(PriceInput line, decimal original, decimal remaining,
        IReadOnlyList<AppliedDiscount> discounts, int precision)
    {
        if (line.Components is null)
            return new(line.LineId, line.UnitPrice, line.Quantity, [PriceComponent(null, line.Tax, original, original - remaining, precision)], discounts);

        var weights = line.Components.Select(c => c.Weight).ToArray();
        if (weights.All(x => x == 0)) Array.Fill(weights, 1m);
        var originals = Allocate(original, weights, precision);
        var discountShares = Allocate(original - remaining, originals, precision);
        var components = line.Components.Select((c, i) => PriceComponent(c.ItemId, c.Tax, originals[i], discountShares[i], precision)).ToArray();
        return new(line.LineId, line.UnitPrice, line.Quantity, components, discounts);
    }

    private static ComponentPrice PriceComponent(Guid? item, TaxBasis tax, decimal original, decimal discount, int precision)
    {
        var amount = original - discount;
        var taxAmount = Round(tax.Inclusive ? amount * tax.Rate / (100m + tax.Rate) : amount * tax.Rate / 100m, precision);
        return new(item, tax, original, discount, tax.Inclusive ? amount - taxAmount : amount, taxAmount);
    }

    public static IReadOnlyList<ComponentPrice> Reverse(PricedLine line, int previousQuantity, int quantity, int precision)
    {
        if (previousQuantity < 0 || quantity <= 0 || quantity > line.Quantity - previousQuantity)
            throw new ArgumentException("Refund quantity exceeds the remaining refundable quantity.");
        decimal Portion(decimal amount) =>
            Round(amount * (previousQuantity + quantity) / line.Quantity, precision) -
            Round(amount * previousQuantity / line.Quantity, precision);
        return line.Components.Select(c =>
        {
            var net = Portion(c.Net);
            var tax = Portion(c.TaxAmount);
            var discount = Portion(c.Discount);
            return new ComponentPrice(c.ItemId, c.Tax, net + discount + (c.Tax.Inclusive ? tax : 0), discount, net, tax);
        }).ToArray();
    }

    private static void ValidateTax(TaxBasis tax)
    {
        if (!Enum.IsDefined(tax.Treatment) || tax.Rate is < 0 or > 100 || (tax.Treatment != TaxTreatment.Taxable && tax.Rate != 0))
            throw new ArgumentException("Invalid tax treatment or percentage.");
    }

    private static decimal[] Allocate(decimal value, decimal[] weights, int precision)
    {
        var result = new decimal[weights.Length];
        if (value == 0) return result;

        var total = weights.Sum();
        var unit = MinorUnit(precision);
        var shares = weights.Select((weight, index) =>
        {
            var exact = value * weight / total;
            result[index] = decimal.Floor(exact / unit) * unit;
            return (Index: index, Remainder: exact - result[index]);
        }).OrderByDescending(x => x.Remainder).ThenBy(x => x.Index).ToArray();
        var undistributed = value - result.Sum();
        foreach (var share in shares)
        {
            if (undistributed == 0) break;
            result[share.Index] += unit;
            undistributed -= unit;
        }
        return result;
    }

    private static decimal MinorUnit(int precision)
    {
        var unit = 1m;
        for (int i = 0; i < precision; i++) unit /= 10m;
        return unit;
    }

    private static decimal Round(decimal amount, int precision) => decimal.Round(amount, precision, MidpointRounding.AwayFromZero);
}
