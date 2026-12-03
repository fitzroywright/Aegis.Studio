using Aegis.Studio.Domain.Pricing;
using Npgsql;
using static Aegis.Studio.Web.Production.CommercialTemplateStore;

namespace Aegis.Studio.Web.Finance;

internal static class DiscountRedemptions
{
    internal static Guid[] Validate(NpgsqlConnection c, NpgsqlTransaction tx, PriceSnapshot pricing, DateTimeOffset now)
    {
        var ruleIds = pricing.Lines.SelectMany(l => l.Discounts).Select(d => d.Input.RuleId).OfType<Guid>().Distinct().Order().ToArray();
        if (ruleIds.Length == 0) return ruleIds;

        // The configuration lock serializes redemptions and prevents changes to limits mid-posting.
        var configuration = PricingConfigurationStore.Get(c, tx, locked: true);
        var date = StudioPricing.BusinessDate(now);
        using var quotes = Command(c, tx, "select to_regclass('studio_quotation_discount_redemptions') is not null");
        bool quotationRedemptions = quotes.ExecuteScalar() is true;
        foreach (Guid id in ruleIds)
        {
            var rule = configuration.Rules.SingleOrDefault(r => r.Id == id);
            if (rule is null || !rule.Active || rule.StartsOn > date || rule.EndsOn < date)
                throw new InvalidOperationException("A discount has expired or been withdrawn. Issue a revised price before proceeding.");
            if (rule.UsageLimit is not int limit) continue;
            const string saleCount = "select (select count(*) from studio_discount_redemptions where rule_id=$1)";
            const string quoteCount = " + (select count(*) from studio_quotation_discount_redemptions where rule_id=$1)";
            using var count = Command(c, tx, saleCount + (quotationRedemptions ? quoteCount : ""), id);
            if ((long)count.ExecuteScalar()! >= limit)
                throw new InvalidOperationException("The discount usage limit has been reached.");
        }
        return ruleIds;
    }
}
