using System.Globalization;
using System.Security.Claims;
using System.Text.Json;
using Aegis.Studio.Domain.Pricing;
using Aegis.Studio.Web.Crm;
using Aegis.Studio.Web.FrontDesk;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Pos;
using Npgsql;
using static Aegis.Studio.Web.Production.CommercialTemplateStore;

namespace Aegis.Studio.Web.Finance;

public sealed record CommercialReportFilter(DateOnly? From, DateOnly? To, Guid? Workspace, Guid? Register, string? Employee,
    Guid? Product, Guid? TaxCategory, Guid? TaxRate, Guid? Rule, string? Purpose, Guid? Customer, string? Status);

public sealed record CommercialReport(string Title, string Basis, string[] Columns, object?[][] Rows, Dictionary<string, decimal> Totals);

public sealed record RegisterFinancials(decimal Original, decimal Discounts, decimal NetBeforeTax,
    decimal TaxCollected, decimal TaxReversed, decimal CustomerCharges, decimal Refunds, decimal Unrecorded)
{
    public decimal NetCustomerCharges => CustomerCharges - Refunds;
}

public sealed class FinancialReports(StudioDatabase database)
{
    private sealed record PostedLine(Guid Id, Guid SaleId, DateTimeOffset At, Guid? Workspace, string Location, Guid? Register, string Employee,
        Guid? Client, string Customer, Guid? Product, string Description, bool IsRefund, ComponentPrice[] Components, AppliedDiscount[] Discounts);

    private static string Date(DateTimeOffset at) => AccountingStore.BusinessDate(at).ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
    private static readonly TaxBasis Unknown = new(TaxTreatment.Unrecorded);
    private const string Basis = "Completed customer charges and sale reversals, based on recorded financial snapshots. Unrecorded tax is included separately.";

    public static RegisterFinancials? RegisterTotals(NpgsqlConnection c, NpgsqlTransaction? tx, Guid? register, DateOnly? date)
    {
        using var schema = Command(c, tx, """
            select to_regclass('studio_pricing_configuration') is not null
              and to_regclass('studio_catalog_line_snapshots') is not null
            """);
        if (schema.ExecuteScalar() is not true) return null;
        var filter = new CommercialReportFilter(date, date, null, register, null, null, null, null, null, null, null, null);
        var rows = Posted(c, tx, filter, [], true).ToArray();
        var charges = rows.Where(x => !x.IsRefund).SelectMany(x => x.Components).ToArray();
        var reversed = rows.Where(x => x.IsRefund).SelectMany(x => x.Components).ToArray();
        return new(charges.Sum(x => x.Original), charges.Sum(x => x.Discount), charges.Sum(x => x.Net),
            charges.Sum(x => x.TaxAmount), reversed.Sum(x => x.TaxAmount), charges.Sum(x => x.Total), reversed.Sum(x => x.Total),
            charges.Where(x => x.Tax.Treatment == TaxTreatment.Unrecorded).Sum(x => x.Total));
    }

    private static IEnumerable<PostedLine> Posted(NpgsqlConnection c, NpgsqlTransaction? tx, CommercialReportFilter filters,
        Guid[] workspaces, bool allWorkspaces)
    {
        using var query = Command(c, tx, """
            with sales as (
                select s.id,s.completed_at_utc,s.cashier_user_id,
                    coalesce(s.pricing_workspace_id,j.workspace_id) workspace,
                    coalesce(s.pricing_register_id,
                        (select e.session_id from studio_register_entries e where e.source_id=s.id and e.kind='Sale' limit 1)) register,
                    j.client_id, j.client_name, s.pricing_snapshot
                from studio_pos_sales s left join studio_jobs j on s.reference_type='StudioJob' and s.reference_id=j.id::text
                where s.status=2 and not s.applies_to_balance and s.reference_type<>'StudioMockGallery'
            ), recorded as (
                select s.id,s.id sale_id,s.completed_at_utc occurred,s.cashier_user_id actor,s.workspace,s.register,s.client_id,s.client_name,l.id line,
                    l.description,l.quantity,coalesce(l.line_total,l.unit_price*l.quantity) amount,false reversal,
                    (select p from jsonb_array_elements(s.pricing_snapshot->'lines') p where p->>'lineId'=l.id::text)->'components' components,
                    (select p from jsonb_array_elements(s.pricing_snapshot->'lines') p where p->>'lineId'=l.id::text)->'discounts' discounts
                from sales s join studio_pos_sale_lines l on l.sale_id=s.id
                union all
                select r.id,s.id,r.created_at_utc,coalesce(e.actor,s.cashier_user_id),s.workspace,e.session_id,s.client_id,s.client_name,l.sale_line_id,
                    ol.description,l.quantity,coalesce(l.line_total,l.unit_price*l.quantity),true,l.pricing_reversal,null::jsonb
                from sales s join studio_pos_refunds r on r.sale_id=s.id join studio_pos_refund_lines l on l.refund_id=r.id
                join studio_pos_sale_lines ol on ol.id=l.sale_line_id
                left join lateral (select re.session_id,re.actor from studio_register_entries re where re.source_id=r.id and re.kind='SaleRefund' limit 1) e on true
            )
            select r.id,r.occurred,r.workspace,coalesce(w.name,'Unassigned'),r.register,coalesce(r.actor,'Unrecorded'),
                r.client_id,coalesce(r.client_name,'Walk-in'),p.catalog_item_id,r.description,r.reversal,r.components::text,r.discounts::text,r.amount,r.sale_id
            from recorded r left join studio_workspaces w on w.id=r.workspace left join studio_catalog_line_snapshots p on p.sale_line_id=r.line
            where ($1 or r.workspace=any($2)) and ($3::date is null or (r.occurred at time zone 'America/Jamaica')::date >= $3)
                and ($4::date is null or (r.occurred at time zone 'America/Jamaica')::date <= $4)
                and ($5::uuid is null or r.workspace=$5) and ($6::uuid is null or r.register=$6)
                and ($7::text is null or lower(r.actor)=lower($7)) and ($8::uuid is null or r.client_id=$8)
            order by r.occurred desc,r.id,r.line
            """, allWorkspaces, workspaces, filters.From, filters.To, filters.Workspace, filters.Register,
            string.IsNullOrWhiteSpace(filters.Employee) ? null : filters.Employee, filters.Customer);
        using var r = query.ExecuteReader();
        while (r.Read())
        {
            var product = NullableGuid(r, 8);
            var discounts = r.IsDBNull(12) ? [] : JsonSerializer.Deserialize<AppliedDiscount[]>(r.GetString(12), PricingConfigurationStore.Json)!;
            if (filters.Rule is Guid rule && !discounts.Any(d => d.Input.RuleId == rule)) continue;
            if (filters.Purpose is { Length: > 0 } purpose && !discounts.Any(d => d.Input.Source == purpose)) continue;
            var components = r.IsDBNull(11)
                ? [new ComponentPrice(null, Unknown, r.GetDecimal(13), 0, r.GetDecimal(13), 0)]
                : JsonSerializer.Deserialize<ComponentPrice[]>(r.GetString(11), PricingConfigurationStore.Json)!;
            components = components.Where(x =>
                (filters.Product is null || filters.Product == product || filters.Product == x.ItemId) &&
                (filters.TaxCategory is null || x.Tax.CategoryId == filters.TaxCategory) &&
                (filters.TaxRate is null || x.Tax.RateId == filters.TaxRate)).ToArray();
            if (components.Length == 0) continue;
            yield return new(r.GetGuid(0), r.GetGuid(14), r.GetFieldValue<DateTimeOffset>(1), NullableGuid(r, 2), r.GetString(3), NullableGuid(r, 4),
                r.GetString(5), NullableGuid(r, 6), r.GetString(7), product, r.GetString(9), r.GetBoolean(10), components, discounts);
        }
    }

    public CommercialReport Create(string kind, string report, CommercialReportFilter filter, ClaimsPrincipal user)
    {
        if (filter.From > filter.To) throw new ArgumentException("Choose an end date on or after the start date.");
        var access = new CrmAccess(database, user);
        if (filter.Workspace is Guid id) access.Workspace(id);
        if (kind == "quotations") return QuotationReport(report, filter, access.Workspaces);
        using var c = database.OpenConnection();
        if (kind == "sales" && report == "bookings")
            return BookingCharges(c, filter, access);
        if (kind == "register" && report is "payments" or "closing")
        {
            if (!RegisterEndpoints.CanManage(user, database)) throw new UnauthorizedAccessException();
            return CashReport(c, report, filter, access);
        }
        var rows = Posted(c, null, filter, access.Workspaces, access.IsAdministrator).ToArray();
        return kind switch
        {
            "tax" => TaxReport(report, rows),
            "discounts" => DiscountReport(report, rows),
            "sales" or "register" => SalesReport(report, rows),
            _ => throw new ArgumentException("Select a valid report category.")
        };
    }

    private static CommercialReport TaxReport(string report, PostedLine[] rows)
    {
        var records = rows.SelectMany(r => r.Components.Select(c => (Row: r, Price: c)))
            .Where(x => report switch
            {
                "taxable" => x.Price.Tax.Treatment == TaxTreatment.Taxable,
                "exempt" => x.Price.Tax.Treatment == TaxTreatment.Exempt,
                "zero" => x.Price.Tax.Treatment == TaxTreatment.ZeroRated,
                "refunds" => x.Row.IsRefund,
                _ => true
            }).ToArray();
        if (report is "details" or "refunds")
            return new(report == "refunds" ? "Tax refunds and adjustments" : "Detailed tax transactions", Basis,
                ["Date", "Sale", "Transaction", "Location", "Item", "Category", "Treatment", "Rate", "Taxable base", "Tax collected", "Tax reversed", "Charge / reversal"],
                records.Select(x => new object?[] { Date(x.Row.At), x.Row.SaleId, x.Row.Id, x.Row.Location, x.Row.Description, x.Price.Tax.CategoryName,
                    x.Price.Tax.Treatment.ToString(), x.Price.Tax.Rate, x.Price.Tax.Treatment == TaxTreatment.Taxable ? x.Price.Net : 0m,
                    x.Row.IsRefund ? 0m : x.Price.TaxAmount, x.Row.IsRefund ? x.Price.TaxAmount : 0m,
                    (x.Row.IsRefund ? -1 : 1) * x.Price.Total }).ToArray(), TaxTotals(records));

        string Key((PostedLine Row, ComponentPrice Price) x) => report switch
        {
            "rate" => x.Price.Tax.RateName is string name ? $"{name} ({x.Price.Tax.Rate:0.####}%)" : x.Price.Tax.Treatment.ToString(),
            "category" => x.Price.Tax.CategoryName ?? x.Price.Tax.Treatment.ToString(),
            "location" => x.Row.Location,
            "liability" => Date(x.Row.At)[..7],
            _ => x.Price.Tax.Treatment.ToString()
        };
        return new(report == "liability" ? "Periodic sales tax liability summary" : "Tax collection summary",
            report == "liability" ? Basis + " Sales-side tax only. Purchase-side input credits are outside this report." : Basis,
            ["Group", "Taxable base", "Tax collected", "Tax reversed", "Net tax", "Customer charges", "Refunds", "Unrecorded charges"],
            records.GroupBy(Key).OrderBy(g => g.Key).Select(g =>
            {
                var result = TaxTotals(g);
                return new object?[] { g.Key, result["Taxable base"], result["Tax collected"], result["Tax reversed"],
                    result["Net tax"], result["Customer charges"], result["Refunds"], result["Unrecorded charges"] };
            }).ToArray(), TaxTotals(records));
    }

    private static Dictionary<string, decimal> TaxTotals(IEnumerable<(PostedLine Row, ComponentPrice Price)> records)
    {
        var charges = records.Where(x => !x.Row.IsRefund).Select(x => x.Price).ToArray();
        var reversed = records.Where(x => x.Row.IsRefund).Select(x => x.Price).ToArray();
        return new()
        {
            ["Taxable base"] = charges.Where(p => p.Tax.Treatment == TaxTreatment.Taxable).Sum(p => p.Net),
            ["Tax collected"] = charges.Sum(p => p.TaxAmount),
            ["Tax reversed"] = reversed.Sum(p => p.TaxAmount),
            ["Net tax"] = charges.Sum(p => p.TaxAmount) - reversed.Sum(p => p.TaxAmount),
            ["Customer charges"] = charges.Sum(p => p.Total),
            ["Refunds"] = reversed.Sum(p => p.Total),
            ["Unrecorded charges"] = charges.Where(p => p.Tax.Treatment == TaxTreatment.Unrecorded).Sum(p => p.Total)
        };
    }

    private static CommercialReport SalesReport(string report, PostedLine[] records)
    {
        string Key(PostedLine row) => report switch { "product" => row.Description, "location" => row.Location,
            "employee" => row.Employee, _ => Date(row.At) };
        var rows = records.GroupBy(Key).OrderBy(x => x.Key).Select(group =>
        {
            var c = group.Where(r => !r.IsRefund).SelectMany(r => r.Components).ToArray();
            var r = group.Where(r => r.IsRefund).SelectMany(x => x.Components).ToArray();
            return new object?[] { group.Key, c.Sum(x => x.Original), c.Sum(x => x.Discount), c.Sum(x => x.Net),
                c.Sum(x => x.TaxAmount), r.Sum(x => x.TaxAmount), c.Sum(x => x.Total), r.Sum(x => x.Total),
                c.Sum(x => x.Total) - r.Sum(x => x.Total) };
        }).ToArray();
        return new("Sales and tax", Basis, ["Group", "Original subtotal", "Discounts", "Net before tax", "Tax collected",
            "Tax reversed", "Customer charges", "Refunds", "Net charges"], rows,
            TaxTotals(records.SelectMany(r => r.Components.Select(c => (r, c)))));
    }

    private static CommercialReport DiscountReport(string report, PostedLine[] records)
    {
        if (report == "gross-net") return SalesReport("daily", records);
        var applied = records.SelectMany(r => r.Discounts.Select(d => (Row: r, Discount: d)))
            .Where(r => report != "coupons" || r.Discount.Input.Source == "Coupon").ToArray();
        var totals = new Dictionary<string, decimal> { ["Discounts applied"] = applied.Sum(x => x.Discount.Amount),
            ["Discounts reversed"] = records.Where(r => r.IsRefund).SelectMany(r => r.Components).Sum(c => c.Discount) };
        if (report == "audit")
            return new("Discount authorization audit", Basis,
                ["Date", "Sale", "Item", "Original line price", "Rule", "Type", "Discount", "Reason", "Applied by", "Approved by"],
                applied.Select(x => new object?[] { Date(x.Row.At), x.Row.Id, x.Row.Description, x.Row.Components.Sum(c => c.Original),
                    x.Discount.Input.Description, x.Discount.Input.Kind.ToString(), x.Discount.Amount, x.Discount.Input.Reason,
                    x.Discount.Input.AppliedBy ?? x.Row.Employee, x.Discount.Input.ApprovedBy }).ToArray(), totals);
        string Key((PostedLine Row, AppliedDiscount Discount) x) => report switch
        {
            "employee" => x.Discount.Input.AppliedBy ?? x.Row.Employee,
            "product" => x.Row.Description,
            "customer" => x.Row.Customer,
            "location" => x.Row.Location,
            "coupons" => x.Discount.Input.CouponCode ?? x.Discount.Input.Description ?? "Coupon",
            "promotion" => x.Discount.Input.Description ?? "Discretionary",
            _ => x.Discount.Input.Kind.ToString()
        };
        return new("Discounts", Basis, ["Group", "Sales with discount", "Discount applied"], applied.GroupBy(Key)
            .OrderBy(g => g.Key).Select(g => new object?[] { g.Key, g.Select(x => x.Row.Id).Distinct().Count(), g.Sum(x => x.Discount.Amount) }).ToArray(), totals);
    }

    private CommercialReport QuotationReport(string report, CommercialReportFilter filter, Guid[] workspaces)
    {
        if (filter.Register.HasValue) throw new ArgumentException("Quotations have no register.");
        var quotes = new StudioQuoteStore(database).ListCommercial(workspaces, filter.Customer).Where(q =>
            (filter.From is null || AccountingStore.BusinessDate(q.CreatedAt) >= filter.From) &&
            (filter.To is null || AccountingStore.BusinessDate(q.CreatedAt) <= filter.To) &&
            (filter.Workspace is null || q.Content.WorkspaceId == filter.Workspace) &&
            (filter.Employee is null || string.Equals(q.Content.AssignedEmployee ?? q.CreatedBy, filter.Employee, StringComparison.OrdinalIgnoreCase)) &&
            (filter.Product is null || q.Content.Lines.Any(l => l.CatalogItemId == filter.Product)) &&
            (filter.Status is null || q.Status.ToString() == filter.Status)).ToArray();
        var issued = quotes.Count(q => q.IssuedAt.HasValue);
        var converted = quotes.Count(q => q.Status == QuotationStatus.ConvertedToBooking);
        var pipeline = quotes.Where(q => q.Status is QuotationStatus.Issued or QuotationStatus.AwaitingAcceptance or QuotationStatus.Accepted).ToArray();
        var basis = "Current revisions only. Conversion rate is converted quotations divided by issued quotations in the selected cohort. Pipeline amounts are separate from sales.";
        var selected = report switch
        {
            "outstanding" or "aging" or "pipeline" => pipeline,
            "awaiting" => quotes.Where(q => q.Status == QuotationStatus.AwaitingAcceptance).ToArray(),
            "accepted" => quotes.Where(q => q.Status == QuotationStatus.Accepted).ToArray(),
            "declined" => quotes.Where(q => q.Status == QuotationStatus.Declined).ToArray(),
            "expired" => quotes.Where(q => q.Status == QuotationStatus.Expired).ToArray(),
            "converted" => quotes.Where(q => q.Status == QuotationStatus.ConvertedToBooking).ToArray(),
            _ => quotes
        };
        var totals = new Dictionary<string, decimal> { ["Quoted"] = quotes.Length, ["Issued"] = issued, ["Converted"] = converted,
            ["Conversion rate (%)"] = issued == 0 ? 0 : decimal.Round(100m * converted / issued, 2) };
        string title = "Quotations";
        if (report is "pipeline" or "employee" or "location" or "conversion" or "average")
        {
            string Key(QuotationDocument q) => report switch { "employee" => q.Content.AssignedEmployee ?? q.CreatedBy,
                "location" => q.Content.Location ?? "Unassigned", "conversion" => Date(q.CreatedAt)[..7], _ => "All" };
            return new(title, basis, ["Group", "Currency", "Quotations", "Issued", "Converted", "Conversion rate (%)", "Total value", "Average value"],
                selected.GroupBy(q => (Key(q), q.Pricing.Currency)).OrderBy(g => g.Key.Item1).Select(g =>
                {
                    int sent = g.Count(q => q.IssuedAt.HasValue), done = g.Count(q => q.Status == QuotationStatus.ConvertedToBooking);
                    return new object?[] { g.Key.Item1, g.Key.Currency, g.Count(), sent, done,
                        sent == 0 ? 0 : decimal.Round(100m * done / sent, 2), g.Sum(q => q.Pricing.Total), decimal.Round(g.Average(q => q.Pricing.Total), 2) };
                }).ToArray(), totals);
        }
        return new(title, basis, ["Reference", "Customer", "Title", "Location", "Issued", "Expires", "Status", "Employee", "Currency", "Total", "Age (days)"],
            selected.Select(q => new object?[] { q.Reference, q.Customer.Name, q.Content.Title, q.Content.Location, q.IssuedAt is { } at ? Date(at) : null,
                Date(q.Content.ExpiresAt), q.Status.ToString(), q.Content.AssignedEmployee ?? q.CreatedBy, q.Pricing.Currency, q.Pricing.Total,
                AccountingStore.BusinessDate(DateTimeOffset.UtcNow).DayNumber - AccountingStore.BusinessDate(q.IssuedAt ?? q.CreatedAt).DayNumber }).ToArray(), totals);
    }

    private static CommercialReport BookingCharges(NpgsqlConnection c, CommercialReportFilter filter, CrmAccess access)
    {
        if (filter.Register.HasValue || filter.Rule.HasValue || filter.TaxRate.HasValue || filter.TaxCategory.HasValue)
            throw new ArgumentException("Filter booking charges by date, workspace, employee, product or customer.");
        using var q = Command(c, null, """
            select coalesce(r.payload->>'quotationReference',r.payload->>'externalBookingId',''),
                r.payload->>'clientName',r.payload->>'title',w.name,r.status,e.created_at_utc,
                r.payload->>'currency',e.amount,
                case when r.payload#>>'{agreedPricing,net}' <> r.payload#>>'{agreedPricing,unrecordedNet}'
                    then (r.payload#>>'{agreedPricing,tax}')::numeric
                     when r.payload#>>'{priceSnapshot,tax,recorded}'='true'
                    then (r.payload#>>'{priceSnapshot,tax,taxMinor}')::numeric/100 end,
                coalesce((r.payload#>>'{agreedPricing,discount}')::numeric,0),
                coalesce((select sum(p.amount) from studio_financial_events p where p.job_id=r.job_id
                    and p.kind in ('Deposit','Payment','PaymentConfirmation','Refund','Reversal')),0)
            from studio_frontdesk_requests r
            join studio_workspaces w on w.id=r.workspace_id
            join studio_financial_events e on e.id=coalesce((r.payload->>'quotationId')::uuid,r.id)
                and e.job_id=r.job_id and e.kind='Charge'
            where ($1 or r.workspace_id=any($2))
                and ($3::date is null or (e.created_at_utc at time zone 'America/Jamaica')::date >= $3)
                and ($4::date is null or (e.created_at_utc at time zone 'America/Jamaica')::date <= $4)
                and ($5::uuid is null or r.workspace_id=$5) and ($6::text is null or lower(e.recorded_by)=lower($6))
                and ($7::uuid is null or (r.payload->>'clientId')::uuid=$7)
                and ($8::uuid is null or (r.payload->'selectedServiceIds') ? ($8::uuid::text))
            order by e.created_at_utc desc
            """, access.IsAdministrator, access.Workspaces, filter.From, filter.To, filter.Workspace, filter.Employee, filter.Customer, filter.Product);
        var data = new List<object?[]>();
        decimal total = 0, payments = 0, tax = 0;
        using var r = q.ExecuteReader();
        while (r.Read())
        {
            var charge = r.GetDecimal(7);
            var taxAmount = r.IsDBNull(8) ? (decimal?)null : r.GetDecimal(8);
            var paid = r.GetDecimal(10);
            total += charge;
            payments += paid;
            tax += taxAmount ?? 0;
            data.Add([r.GetString(0), r.GetString(1), r.GetString(2), r.GetString(3), r.GetString(4),
                Date(r.GetFieldValue<DateTimeOffset>(5)), r.GetString(6), r.GetDecimal(9),
                taxAmount is decimal recorded ? charge - recorded : null, taxAmount, charge, paid, Math.Max(0, charge - paid)]);
        }
        return new("Booking charges and payments",
            "Agreed quotation and published booking charges with related job ledger payments. Charged tax is separate from the register tax collection totals.",
            ["Reference", "Customer", "Title", "Workspace", "Booking status", "Charge date", "Currency", "Discounts", "Net before tax",
                "Tax on charge", "Customer charge", "Payments net of reversals", "Balance"], data.ToArray(),
            new() { ["Customer charges"] = total, ["Recorded tax on charges"] = tax, ["Payments net of reversals"] = payments });
    }

    private CommercialReport CashReport(NpgsqlConnection c, string report, CommercialReportFilter filter, CrmAccess access)
    {
        if (!access.IsAdministrator && (filter.Register is null || filter.Workspace is not null))
            throw new UnauthorizedAccessException();
        if (filter.Workspace is not null || filter.Product is not null || filter.Rule is not null || filter.TaxRate is not null ||
            filter.TaxCategory is not null || filter.Customer is not null || filter.Purpose is not null)
            throw new ArgumentException("Cash reports support date, register and employee filters.");
        if (report == "payments")
        {
            var entries = AccountingStore.ReadEntries(c, null, """
                ($1::date is null or business_date >= $1) and ($2::date is null or business_date <= $2)
                and ($3::uuid is null or session_id=$3) and ($4::text is null or lower(actor)=lower($4))
                and kind in ('Sale','SaleRefund','Deposit','DepositReversal','Settlement','SettlementRefund')
                """, filter.From, filter.To, filter.Register, filter.Employee);
            return new("Payment method summary", "Cash reporting based on tender postings, including settlements and deposits.",
                ["Method", "Payments", "Refunds", "Net"],
                entries.GroupBy(e => e.Tender).Select(g => new object?[] { g.Key?.ToString(), g.Where(e => e.Amount > 0).Sum(e => e.Amount),
                    -g.Where(e => e.Amount < 0).Sum(e => e.Amount), g.Sum(e => e.Amount) }).ToArray(),
                new() { ["Net payments"] = entries.Sum(e => e.Amount) });
        }
        using var q = Command(c, null, """
            select id,terminal_id,cashier_user_id,closed_at_utc,expected_cash,counted_cash,counted_cash-expected_cash
            from studio_register_sessions
            where closed_at_utc is not null and ($1::date is null or (closed_at_utc at time zone 'America/Jamaica')::date >= $1)
                and ($2::date is null or (closed_at_utc at time zone 'America/Jamaica')::date <= $2)
                and ($3::uuid is null or id=$3) and ($4::text is null or lower(cashier_user_id)=lower($4))
            order by closed_at_utc desc
            """, filter.From, filter.To, filter.Register, filter.Employee);
        using var r = q.ExecuteReader();
        var result = new List<object?[]>();
        while (r.Read())
            result.Add([r.GetGuid(0), r.GetString(1), r.GetString(2), Date(r.GetFieldValue<DateTimeOffset>(3)),
                r.IsDBNull(4) ? null : r.GetDecimal(4), r.IsDBNull(5) ? null : r.GetDecimal(5), r.IsDBNull(6) ? null : r.GetDecimal(6)]);
        return new("Register closing reconciliation", "Persisted closed-register cash counts and expected cash.",
            ["Register", "Terminal", "Cashier", "Closed", "Expected cash", "Actual cash", "Variance"], result.ToArray(), []);
    }

    private static Guid? NullableGuid(NpgsqlDataReader r, int index) => r.IsDBNull(index) ? null : r.GetGuid(index);
}
