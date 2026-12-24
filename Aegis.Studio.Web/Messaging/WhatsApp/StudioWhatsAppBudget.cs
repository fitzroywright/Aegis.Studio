using System.Text.Json;
using Aegis.Studio.Web.Persistence;
using Npgsql;
using static Aegis.Studio.Web.Messaging.StudioUnifiedMessaging;
using static Aegis.Studio.Web.Messaging.WhatsApp.StudioWhatsAppWebhook;

namespace Aegis.Studio.Web.Messaging.WhatsApp;

public sealed record WhatsAppRate(string Category, string Prefix, DateOnly EffectiveFrom, decimal Usd,
    DateOnly? EffectiveUntil = null);

internal sealed class StudioWhatsAppBudget(StudioDatabase database, IConfiguration configuration)
{
    private readonly IConfigurationSection options = configuration.GetSection("Messaging:WhatsApp:Budget");
    private const int StandardMonthlyFreeServiceMessages = 1000;

    private decimal Limit => Math.Max(0, options.GetValue("MonthlyLimitUsd", 100m));
    private TimeZoneInfo TimeZone => TimeZoneInfo.FindSystemTimeZoneById(options["AccountTimeZone"] ?? "UTC");

    private DateOnly BillingDate(DateTimeOffset now) => DateOnly.FromDateTime(TimeZoneInfo.ConvertTime(now, TimeZone).DateTime);
    private static DateOnly Month(DateOnly date) => new(date.Year, date.Month, 1);

    internal void Reserve(NpgsqlConnection c, NpgsqlTransaction tx, Guid id, string scope, string number,
        string category, bool simulated = false, DateTimeOffset? freeEntryUntil = null)
    {
        var date = BillingDate(DateTimeOffset.UtcNow);
        var month = Month(date);
        LockRequest(c, tx, $"whatsapp-budget:{month:yyyy-MM}");
        decimal estimate = freeEntryUntil > DateTimeOffset.UtcNow ? 0 : Estimate(c, tx, date, scope, number, category, simulated);
        var current = Totals(c, tx, month, simulated);
        if (estimate > 0 && current.Committed + estimate > (simulated ? options.GetValue("SimulationLimitUsd", 1m) : Limit))
            throw new WhatsAppDispatchException("The monthly WhatsApp budget is exhausted.");

        using var save = new NpgsqlCommand("""
            insert into studio_whatsapp_spending(delivery_id,provider_scope,month,category,estimated_usd,reserved_usd,state)
            values($1,$2,$3,$4,$5,$5,$6)
            """, c, tx);
        Add(save, id, scope, month, category, estimate, simulated ? "Simulated" : "Reserved");
        save.ExecuteNonQuery();
    }

    private decimal Estimate(NpgsqlConnection c, NpgsqlTransaction tx, DateOnly date, string scope,
        string recipient, string category, bool simulated)
    {
        if (simulated) return Math.Max(0, options.GetValue("SimulationMessageUsd", 0.1m));
        if (category == "unspecified")
            throw new WhatsAppDispatchException("Configure the Meta category for this approved WhatsApp template.");
        if (category == "service")
        {
            if (date < new DateOnly(2026, 10, 1)) return 0;
            int allowance = Math.Max(0, options.GetValue("FreeServiceMessagesPerNumber", StandardMonthlyFreeServiceMessages));
            using var count = new NpgsqlCommand("""
                select (select count(*) from studio_whatsapp_spending
                        where provider_scope=$1 and month=$2 and category='service' and state not in ('Released','Simulated')
                          and coalesce(provider_pricing_type,'')<>'free_entry_point')
                     + (select count(*) from studio_whatsapp_dispatch d
                        where d.provider_scope=$1 and d.status not in ('Rejected','Failed')
                          and date_trunc('month',d.status_at at time zone $3)::date=$2
                          and not exists(select 1 from studio_whatsapp_spending s where s.delivery_id=d.delivery_id))
                """, c, tx);
            Add(count, scope, Month(date), TimeZone.Id);
            if ((long)count.ExecuteScalar()! < allowance) return 0;
        }

        var rates = options.GetSection("Rates").Get<WhatsAppRate[]>() ?? [];
        var rate = rates.Where(rate => rate.Category.Equals(category, StringComparison.OrdinalIgnoreCase) &&
                rate.EffectiveFrom <= date && (rate.EffectiveUntil is null || rate.EffectiveUntil > date) &&
                (rate.Prefix == "*" || recipient.StartsWith(rate.Prefix, StringComparison.Ordinal)))
            .OrderByDescending(rate => rate.Prefix == "*" ? 0 : rate.Prefix.Length)
            .ThenByDescending(rate => rate.EffectiveFrom)
            .ThenByDescending(rate => rate.Usd)
            .FirstOrDefault();
        if (rate is null || rate.Usd < 0 || rate.Usd > 1000)
            throw new WhatsAppDispatchException("Configure the effective USD rate for this WhatsApp destination and message category.");
        return rate.Usd;
    }

    internal static void Observe(NpgsqlConnection c, NpgsqlTransaction tx, Guid id, string scope,
        string state, JsonElement pricing)
    {
        if (state is not ("Read" or "Delivered" or "Failed" or "Rejected")) return;
        bool? billable = Field(pricing, "billable").ValueKind switch
        {
            JsonValueKind.True => true,
            JsonValueKind.False => false,
            _ => null
        };
        using var cmd = new NpgsqlCommand("""
            update studio_whatsapp_spending
            set state=case when $3 in ('Rejected','Failed') then 'Released'
                      when $4::boolean is false then 'ProviderFree'
                      when $4::boolean is true then 'ProviderBillable'
                      when state in ('ProviderFree','ProviderBillable') then state else 'DeliveredEstimate' end,
                settled_at=coalesce(settled_at,now()),
                provider_category=coalesce($5,provider_category),
                provider_pricing_type=coalesce($6,provider_pricing_type)
            where delivery_id=$1 and provider_scope=$2 and state<>'Simulated'
            """, c, tx);
        Add(cmd, id, scope, state, billable, PricingLabel(Text(pricing, "category")), PricingLabel(Text(pricing, "type")));
        cmd.ExecuteNonQuery();
    }

    internal object Summary()
    {
        using var c = database.OpenConnection();
        var month = Month(BillingDate(DateTimeOffset.UtcNow));
        var totals = Totals(c, null, month, false);
        var simulation = Totals(c, null, month, true);
        return new { month, currency = "USD", monthlyLimit = Limit, totals.Estimated, totals.Reserved,
            totals.ProviderBillableEstimate, totals.Billed, totals.Committed, simulated = simulation.Committed,
            warningPercent = Threshold(totals.Committed) };
    }

    internal int WarningPercent()
    {
        using var c = database.OpenConnection();
        return Threshold(Totals(c, null, Month(BillingDate(DateTimeOffset.UtcNow)), false).Committed);
    }

    private int Threshold(decimal committed)
    {
        decimal ratio = Limit > 0 ? committed / Limit * 100 : 100;
        return new[] { 50, 75, 90, 100 }.LastOrDefault(value => ratio >= value);
    }

    internal void RecordBilling(string scope, DateOnly month, DateTimeOffset through, decimal usd, string actor)
    {
        if (month != Month(month) || Month(BillingDate(through.AddTicks(-1))) != month ||
            through > DateTimeOffset.UtcNow || usd < 0 || usd > 1_000_000m)
            throw new ArgumentException("Enter the USD billed to this sender and the end of the covered portion of the billing month.");

        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        LockRequest(c, tx, $"whatsapp-budget:{month:yyyy-MM}");
        using var cmd = new NpgsqlCommand("""
            insert into studio_whatsapp_billing(provider_scope,month,covered_until,actual_usd,recorded_by)
            values($1,$2,$3,$4,$5)
            on conflict(provider_scope,month) do update set covered_until=excluded.covered_until,
                actual_usd=excluded.actual_usd,recorded_by=excluded.recorded_by,recorded_at=now()
            where studio_whatsapp_billing.covered_until<=excluded.covered_until
            """, c, tx);
        Add(cmd, scope, month, through.ToUniversalTime(), usd, actor);
        if (cmd.ExecuteNonQuery() != 1) throw new ArgumentException("The recorded report already covers a later period.");
        tx.Commit();
    }

    private static Spend Totals(NpgsqlConnection c, NpgsqlTransaction? tx, DateOnly month, bool simulated)
    {
        using var cmd = new NpgsqlCommand("""
            with ledger as (
                select s.*, b.covered_until from studio_whatsapp_spending s
                left join studio_whatsapp_billing b on b.provider_scope=s.provider_scope and b.month=s.month
                where s.month=$1 and (s.state='Simulated')=$2
            ), actual as (
                select coalesce(sum(actual_usd),0) as billed from studio_whatsapp_billing
                where month=$1 and not $2
            )
            select coalesce(sum(estimated_usd),0),
                   coalesce(sum(reserved_usd) filter(where state='Reserved'),0),
                   coalesce(sum(reserved_usd) filter(where state='ProviderBillable'),0),
                   (select billed from actual),
                   coalesce(sum(reserved_usd) filter(where state not in ('Released','ProviderFree')
                      and (settled_at is null or covered_until is null or settled_at>=covered_until)),0)+(select billed from actual)
            from ledger
            """, c, tx);
        Add(cmd, month, simulated);
        using var r = cmd.ExecuteReader();
        r.Read();
        return new(r.GetDecimal(0), r.GetDecimal(1), r.GetDecimal(2), r.GetDecimal(3), r.GetDecimal(4));
    }

    private static string? PricingLabel(string? value) =>
        value is { Length: > 0 and <= 40 } && value.All(c => char.IsAsciiLetter(c) || c == '_') ? value : null;

    private sealed record Spend(decimal Estimated, decimal Reserved, decimal ProviderBillableEstimate, decimal Billed, decimal Committed);
}
