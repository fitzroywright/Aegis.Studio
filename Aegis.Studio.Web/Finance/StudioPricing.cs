using Aegis.Studio.Domain.Pricing;
using Aegis.Studio.Web.Pos;

namespace Aegis.Studio.Web.Finance;

public sealed record DiscountSelection(Guid? LineId = null, Guid? RuleId = null, string? CouponCode = null,
    DiscountKind? Kind = null, decimal? Value = null, string? Reason = null);

public sealed record StudioPriceLine(PriceInput Input, PosCatalogItem? Product);

public sealed record StudioPriceResult(PriceSnapshot Snapshot, DiscountAuthority Authority);

public static class StudioPricing
{
    public static PriceInput CatalogueLine(PricingConfiguration configuration, IReadOnlyDictionary<Guid, PosCatalogItem> catalogue,
        PosCatalogItem product, Guid lineId, decimal? customPrice, int quantity, DateOnly date, Guid? workspace)
    {
        if (product.Bundle is { Length: > 0 } && configuration.Tax.Enabled)
        {
            var tax = new TaxBasis(TaxTreatment.Unrecorded, Inclusive: product.TaxInclusive ?? configuration.Tax.InclusivePrices);
            var components = product.Bundle.Select(part =>
            {
                if (!catalogue.TryGetValue(part.CatalogItemId, out var item))
                    throw new ArgumentException("A package component is absent from the catalogue.");
                var basis = configuration.ResolveTax(item, date, workspace) with { Inclusive = tax.Inclusive };
                return new PriceComponent(item.Id, item.UnitPrice * part.Quantity, basis);
            }).ToArray();
            return new(lineId, customPrice ?? product.UnitPrice, quantity, tax, product.DiscountEligible, components);
        }
        return new(lineId, customPrice ?? product.UnitPrice, quantity, configuration.ResolveTax(product, date, workspace), product.DiscountEligible);
    }

    public static StudioPriceResult Calculate(PricingConfiguration configuration, IReadOnlyList<StudioPriceLine> lines,
        IReadOnlyList<DiscountSelection> selections, string actor, bool allowDiscount, Guid? customer, Guid? workspace,
        DateTimeOffset now, string currency = "JMD", IReadOnlyDictionary<Guid, PricedLine>? frozenLines = null)
    {
        if (selections.Count > 100)
            throw new ArgumentException("Apply at most 100 discounts.");
        if (selections.Count > 0 && !allowDiscount)
            throw new UnauthorizedAccessException("Applying discounts requires permission.");
        var date = BusinessDate(now);
        var requested = selections.Select(selection =>
        {
            if (selection.RuleId.HasValue && !string.IsNullOrWhiteSpace(selection.CouponCode))
                throw new ArgumentException("Select a discount rule or enter a coupon code.");
            if (selection.Reason?.Length > 500) throw new ArgumentException("Use a discount reason of at most 500 characters.");
            StudioDiscountRule? rule = null;
            if (selection.RuleId.HasValue || !string.IsNullOrWhiteSpace(selection.CouponCode))
            {
                rule = configuration.Rules.SingleOrDefault(r => selection.RuleId.HasValue
                    ? r.Id == selection.RuleId && r.CouponCode is null
                    : string.Equals(r.CouponCode, selection.CouponCode?.Trim(), StringComparison.OrdinalIgnoreCase));
                if (rule is null || !rule.Active || rule.StartsOn > date || rule.EndsOn < date ||
                    (!Matches(rule.Customers, customer) || !Matches(rule.Workspaces, workspace)))
                    throw new ArgumentException("This discount or coupon is unavailable for the transaction.");
            }

            if ((rule is null || rule.Purpose == DiscountPurpose.Discretionary) &&
                configuration.Limits.DiscretionaryReasonRequired && string.IsNullOrWhiteSpace(selection.Reason))
                throw new ArgumentException("Record a reason for the discretionary discount.");

            Guid[] eligible = lines.Where(line => line.Input.DiscountEligible &&
                (selection.LineId is null || selection.LineId == line.Input.LineId) &&
                (rule is null || Allows(rule, line.Product))).Select(line => line.Input.LineId).ToArray();
            if (eligible.Length == 0) throw new ArgumentException("No eligible items for the discount.");
            var input = new DiscountInput(rule?.Kind ?? selection.Kind ?? throw new ArgumentException("Select a discount type."),
                rule?.Value ?? selection.Value ?? throw new ArgumentException("Enter a discount value."),
                eligible, rule?.Id, rule?.Name ?? "Discretionary discount", rule?.Maximum, rule?.Minimum ?? 0,
                selection.Reason?.Trim(), actor, Source: rule?.Purpose.ToString(), CouponCode: rule?.CouponCode, LineLevel: selection.LineId.HasValue);
            return (Rule: rule, Input: input);
        }).OrderByDescending(x => x.Rule?.Priority ?? 0).ToArray();
        if (requested.Where(x => x.Rule is not null).GroupBy(x => x.Rule!.Id).Any(g => g.Count() > 1))
            throw new ArgumentException("Apply each discount rule only once per transaction.");
        foreach (var entry in requested.Where(x => x.Rule is { Stackable: false }))
            if (requested.Any(other => other.Input != entry.Input && other.Input.EligibleLines!.Intersect(entry.Input.EligibleLines!).Any()))
                throw new ArgumentException($"The discount {entry.Rule!.Name} cannot be combined on the same items.");

        var snapshot = PricingEngine.Calculate(lines.Select(x => x.Input).ToArray(), requested.Select(x => x.Input).ToArray(),
            currency, 2, now);
        if (frozenLines is not null)
            snapshot = snapshot with { Lines = snapshot.Lines.Select(l => frozenLines.GetValueOrDefault(l.LineId) ?? l).ToArray() };
        if (requested.Length == 0) return new(snapshot, DiscountAuthority.Cashier);
        // Check allocated percentage discounts by line as well as at checkout level.
        // Fixed discounts use the separate amount limit.
        decimal PercentageDiscount(PricedLine line) =>
            line.Discounts.Where(d => d.Input.Kind == DiscountKind.Percentage).Sum(d => d.Amount);
        var percent = snapshot.Original == 0 ? 0 : snapshot.Lines.Sum(PercentageDiscount) * 100 / snapshot.Original;
        percent = Math.Max(percent, snapshot.Lines.Where(l => l.Original > 0)
            .Select(l => PercentageDiscount(l) * 100 / l.Original).DefaultIfEmpty().Max());
        var fixedAmount = snapshot.Lines.SelectMany(l => l.Discounts).Where(d => d.Input.Kind == DiscountKind.FixedAmount).Sum(d => d.Amount);
        var limits = configuration.Limits;
        var required = requested.Max(x => x.Rule?.Authority ?? DiscountAuthority.Cashier);
        if (!limits.Manager.Covers(percent, fixedAmount)) throw new ArgumentException("The discount exceeds the manager limit.");
        var limitLevel = limits.Cashier.Covers(percent, fixedAmount) ? DiscountAuthority.Cashier
            : limits.Supervisor.Covers(percent, fixedAmount) ? DiscountAuthority.Supervisor : DiscountAuthority.Manager;
        return new(snapshot, (DiscountAuthority)Math.Max((int)required, (int)limitLevel));
    }

    public static DateOnly BusinessDate(DateTimeOffset now) =>
        DateOnly.FromDateTime(TimeZoneInfo.ConvertTimeBySystemTimeZoneId(now, "America/Jamaica").DateTime);

    private static bool Matches(Guid[]? values, Guid? value) => values is not { Length: > 0 } ||
        (value.HasValue && values.Contains(value.Value));

    private static bool Allows(StudioDiscountRule rule, PosCatalogItem? product) =>
        Matches(rule.Items, product?.Id) &&
        (rule.Categories is not { Length: > 0 } || product is not null && rule.Categories.Contains(product.Category, StringComparer.OrdinalIgnoreCase)) &&
        (rule.Purpose != DiscountPurpose.Package || product?.Bundle is { Length: > 0 });
}
