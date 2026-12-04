using System.Text.Json;
using Aegis.Studio.Domain.Pricing;
using Aegis.Studio.Web.Bookings;
using Aegis.Studio.Web.FrontDesk;
using Npgsql;
using static Aegis.Studio.Web.Production.CommercialTemplateStore;

namespace Aegis.Studio.Web.Pos;

public sealed record JobPaymentSummary(string Customer, string Description, string? Reference, string Status,
    Guid WorkspaceId, string Currency, PriceSnapshot? Pricing, PublicBookingTax? BookingTax,
    decimal? TotalCharges, decimal Paid, decimal Refunds, decimal? RequiredDeposit, decimal? DepositPaid,
    bool PendingBooking, decimal? LedgerDiscount = null, bool IncompletePricing = false, Guid? BookingRequestId = null)
{
    public decimal? Balance => TotalCharges is decimal total ? Math.Max(0, total - Paid) : null;
    public decimal? DepositOutstanding => RequiredDeposit is decimal required ? Math.Max(0, required - (DepositPaid ?? 0)) : null;

    internal static JobPaymentSummary Read(NpgsqlConnection connection, NpgsqlTransaction? transaction, Guid job, bool includeSales = true)
    {
        const string saleSnapshots = """
            left join lateral (
                select jsonb_agg(pricing_snapshot order by completed_at_utc,id) filter(where pricing_snapshot is not null)::text snapshots,
                    coalesce(bool_or(pricing_snapshot is null),false) incomplete
                from studio_pos_sales where reference_type='StudioJob' and reference_id=j.id::text and status=2 and not applies_to_balance
            ) s on true
            """;
        using var query = Command(connection, transaction, $"""
            select j.client_name,j.title,v.intake_reference,j.status,j.workspace_id,r.status,r.payload::text,
                r.id,coalesce(f.charges,0),coalesce(f.paid,0),coalesce(f.refunds,0),coalesce(f.discount,0),
                coalesce(f.priced,false),coalesce(f.has_charge,false),coalesce(d.deposit,0),
                f.sales,f.sale_refunds,{(includeSales ? "s.snapshots,s.incomplete" : "null::text,false")},
                f.charge_snapshots,coalesce(f.unpriced_charge,false)
            from studio_jobs j
            left join studio_conversations v on v.id=j.conversation_id
            left join lateral (
                select id,status,payload from studio_frontdesk_requests where job_id=j.id
                order by created_at_utc desc,id desc limit 1
            ) r on true
            left join lateral (
                select sum(amount) filter(where lower(kind) in ('charge','adjustment','discount')) charges,
                    sum(amount) filter(where lower(kind) in ('payment','paymentconfirmation','deposit','refund','reversal')
                        or ($2 and lower(kind) in ('pos sale','pos refund'))) paid,
                    sum(amount) filter(where $2 and lower(kind) in ('pos sale','pos refund')) sales,
                    -sum(amount) filter(where $2 and lower(kind)='pos refund') sale_refunds,
                    -sum(amount) filter(where lower(kind) in ('refund','reversal')) refunds,
                    -sum(amount) filter(where lower(kind)='discount') discount,
                    bool_or(lower(kind) in ('charge','adjustment','discount')) priced,
                    bool_or(lower(kind)='charge') has_charge,
                    jsonb_agg(pricing_snapshot order by created_at_utc,id)
                        filter(where lower(kind)='charge' and pricing_snapshot is not null)::text charge_snapshots,
                    bool_or(pricing_snapshot is null) filter(where lower(kind)='charge') unpriced_charge
                from studio_financial_events where job_id=j.id
            ) f on true
            left join lateral (
                select sum(amount) deposit from studio_frontdesk_deposits where request_id=r.id
            ) d on true
            {(includeSales ? saleSnapshots : "")}
            where j.id=$1
            """, job, includeSales);
        using var row = query.ExecuteReader();
        if (!row.Read()) throw new KeyNotFoundException("Job was not found.");
        var request = row.IsDBNull(6) ? null : JsonSerializer.Deserialize<PendingBookingRequest>(row.GetString(6), JsonSerializerOptions.Web);
        var booked = request?.PriceSnapshot;
        var pricing = request?.AgreedPricing ?? booked?.Tax?.Pricing;
        var publishedTotal = pricing?.Total ?? booked?.PriceMinor / 100m;
        var ledgerTotal = row.GetDecimal(8);
        var total = row.GetBoolean(12) ? ledgerTotal : publishedTotal;
        // Add the published charge only while it is absent from the pending booking's ledger.
        if (!row.IsDBNull(5) && row.GetString(5) is not ("Confirmed" or "Cancelled") && !row.GetBoolean(13) &&
            publishedTotal.HasValue && row.GetBoolean(12))
            total = publishedTotal + ledgerTotal;
        if (!row.IsDBNull(15)) total = (total ?? 0) + row.GetDecimal(15);
        var snapshots = new List<PriceSnapshot>();
        if (pricing is not null) snapshots.Add(pricing);
        if (!row.IsDBNull(19))
            snapshots.AddRange(JsonSerializer.Deserialize<PriceSnapshot[]>(row.GetString(19), Finance.PricingConfigurationStore.Json)!);
        if (!row.IsDBNull(17) && (publishedTotal is null || pricing is not null))
            snapshots.AddRange(JsonSerializer.Deserialize<PriceSnapshot[]>(row.GetString(17), Finance.PricingConfigurationStore.Json)!);
        if (snapshots.Count > 0)
            pricing = snapshots[0] with { Lines = snapshots.SelectMany(snapshot => snapshot.Lines).ToArray() };
        var paid = row.GetDecimal(9);
        var refunds = row.GetDecimal(10);
        var reference = request?.QuotationReference ?? (row.IsDBNull(2) ? null : row.GetString(2));
        if (string.IsNullOrWhiteSpace(reference) && Guid.TryParse(request?.ExternalBookingId, out _) == false)
            reference = request?.ExternalBookingId;
        return new(row.GetString(0), row.GetString(1), reference, row.GetString(3), row.GetGuid(4),
            request?.Currency ?? "JMD", pricing, booked?.Tax, total, paid, refunds + (row.IsDBNull(16) ? 0 : row.GetDecimal(16)), request?.RequiredDeposit,
            request is null ? null : Math.Max(0, row.GetDecimal(14) - refunds),
            !row.IsDBNull(5) && row.GetString(5) is not ("Confirmed" or "Cancelled"), row.GetDecimal(11), row.GetBoolean(18) || (publishedTotal is null && row.GetBoolean(20)),
            row.IsDBNull(7) ? null : row.GetGuid(7));
    }
}
