using System.Text.Json;
using Aegis.Pos.Core;
using Aegis.Studio.Domain.Pricing;
using Aegis.Studio.Web.Finance;
using Aegis.Studio.Web.FrontDesk;
using Aegis.Studio.Web.Pos;
using Npgsql;
using static Aegis.Studio.Web.Production.CommercialTemplateStore;

namespace Aegis.Studio.Web.Operations;

internal static class DemoCommercialData
{
    internal static string NonTaxableCharge(Guid line, decimal amount, DateTimeOffset at) =>
        JsonSerializer.Serialize(PricingEngine.Calculate([new(line, amount, 1, new(TaxTreatment.OutsideScope))],
            [], "JMD", 2, at), PricingConfigurationStore.Json);

    internal static void RecordBookingCharge(NpgsqlConnection connection, NpgsqlTransaction transaction,
        Guid charge, Guid job, decimal price)
    {
        var pricedAt = DateTimeOffset.UtcNow.AddDays(-1);
        Execute(connection,transaction,"""
            insert into studio_financial_events(id,job_id,kind,amount,note,recorded_by,created_at_utc,pricing_snapshot)
            values($1,$2,'Charge',$3,'DEMO booking charge','demo-seed',$4,$5::jsonb)
            on conflict(id) do update set amount=excluded.amount,pricing_snapshot=excluded.pricing_snapshot
            """,charge,job,price,pricedAt,NonTaxableCharge(charge,price,pricedAt));
    }

    internal static void SeedBaseBookingPrices(NpgsqlConnection connection,NpgsqlTransaction transaction)
    {
        // Each base scenario has a deterministic fictional deposit from SeedStatements.
        (int Number, decimal Price)[] prices =
            [(1,15000m),(2,5000m),(4,80000m),(5,50000m),(7,35000m),(8,20000m)];
        foreach (var (number, price) in prices)
        {
            var job = DemoDataExpansion.Id(3,number);
            using var eligible = Command(connection,transaction,"""
                select exists(select 1 from studio_financial_events
                    where id=$1 and job_id=$2 and kind='Deposit')
                """,DemoDataExpansion.Id(5,number),job);
            if (eligible.ExecuteScalar() is true && JobPaymentSummary.Read(connection,transaction,job).TotalCharges is null)
                RecordBookingCharge(connection,transaction,DemoDataExpansion.Id(50,number),job,price);
        }
    }

    private const string Marker = "demo-data-commercial-v1";
    private static Guid Id(int id) => DemoDataExpansion.Id(149, id);

    public static void Seed(NpgsqlConnection c, NpgsqlTransaction tx, string actor)
    {
        // This runs only inside the explicit clear-and-recreate demo workflow.
        using var claim = Command(c, tx, """
            insert into studio_state(key,value,updated_at_utc) values($1,$2,now()) on conflict do nothing
            """, Marker, actor);
        if (claim.ExecuteNonQuery() == 0) return;

        var config = PricingConfigurationStore.Get(c, tx, locked: true);
        var now = DateTimeOffset.UtcNow;
        var date = StudioPricing.BusinessDate(now);
        var reduced = new StudioTaxCategory(Id(5), "Reduced demo tax", TaxTreatment.Taxable);
        var categories = PricingConfiguration.Default.Tax.Categories.Concat([reduced]).ToArray();
        var standard = categories[0];
        var rate = new StudioTaxRate(Id(1), standard.Id, "DEMO-STUDIO", "Demo studio tax", "Illustrative rate", 12.5m, date.AddDays(-30), null, true);
        var earlier = rate with { Id = Id(2), Name = "Earlier demo studio tax", Percent = 10, StartsOn = date.AddYears(-1), EndsOn = date.AddDays(-31) };
        var promotion = new StudioDiscountRule(Id(3), "Studio portrait week", null, DiscountPurpose.Promotion, DiscountKind.Percentage,
            10, date.AddDays(-7), date.AddDays(7), true, Items: [Id(10)]);
        var coupon = new StudioDiscountRule(Id(4), "Print package credit", null, DiscountPurpose.Coupon, DiscountKind.FixedAmount,
            250, date.AddDays(-7), date.AddDays(7), true, "DEMO250", Items: [Id(14)], UsageLimit: 20, Authority: DiscountAuthority.Manager);
        var secondary = new StudioTaxRate(Id(6), reduced.Id, "DEMO-REDUCED", "Reduced studio tax", null, 5m, date.AddYears(-1), null, true);
        config = config with { Revision = config.Revision + 1, Tax = new(true, null, false, categories, [rate, earlier, secondary]), Rules = [promotion, coupon],
            Limits = new(new(10, 100), new(25, 500), new(100, 10000)) };
        config.Validate();
        Execute(c, tx, """
            update studio_pricing_configuration set configuration=$1::jsonb, revision=$2,updated_by=$3,updated_at=now()
            where singleton
            """, JsonSerializer.Serialize(config, PricingConfigurationStore.Json), config.Revision, actor);

        var products = new[]
        {
            Product(10, "PORTRAIT", "Studio portrait sitting", "Service", 2500, standard.Id, false),
            Product(11, "FRAME", "Framed print", "Prints", 2250, standard.Id, true),
            Product(12, "ALBUM", "Exempt archive album (demo)", "Albums", 1800, categories[3].Id, false),
            Product(13, "DIGITAL", "Zero-rated digital copy (demo)", "Digital", 900, categories[2].Id, false),
            Product(14, "COLLECTION", "Portrait and archive collection", "Packages", 4200, standard.Id, false) with
            { Bundle = [new(Id(10), 1), new(Id(12), 1), new(Id(13), 1), new(Id(15), 1)] },
            Product(15, "MOUNT", "Additional print mount", "Prints", 550, reduced.Id, false),
            Product(16, "DELIVERY", "Outside-scope delivery (demo)", "Service", 250, categories[4].Id, false)
        };
        foreach (var p in products)
            Execute(c, tx, """
                insert into studio_pos_catalog(id,code,name,category,unit_price,is_active,sort_order,updated_at_utc,tax_category_id,tax_inclusive,bundle)
                values($1,$2,$3,$4,$5,true,0,now(),$6,$7,$8::jsonb)
                """, p.Id, p.Code, p.Name, p.Category, p.UnitPrice, p.TaxCategoryId, p.TaxInclusive,
                JsonSerializer.Serialize(p.Bundle ?? []));
        var catalogue = products.ToDictionary(p => p.Id);
        var job = DemoDataExpansion.Id(41, 101);
        using var workspaceQuery = Command(c, tx, "select workspace_id from studio_jobs where id=$1", job);
        if (workspaceQuery.ExecuteScalar() is not Guid workspace) return;
        var closed = new RegisterSession(Id(20), "Demo Counter", actor, 10000, now.AddDays(-4), null, null, null, null, "Open");
        var open = new RegisterSession(Id(21), "Demo Reception", actor, 6000, now.AddHours(-1), null, null, null, null, "Open");
        foreach (var register in new[] { closed, open })
        {
            Execute(c, tx, "insert into studio_register_terminals(terminal_id,enabled,workspace_id) values($1,true,$2) on conflict do nothing",
                register.TerminalId, workspace);
            Execute(c, tx, """
                insert into studio_register_sessions(id,terminal_id,cashier_user_id,opening_float,opened_at_utc,status)
                values($1,$2,$3,$4,$5,'Open')
                """, register.Id, register.TerminalId, actor, register.OpeningFloat, register.OpenedAtUtc);
            Ledger(register.Id, register, register.Id, null, "OpeningFloat", register.OpeningFloat, register.OpenedAtUtc, null);
        }
        Sale(30, products[4], 2, closed, now.AddDays(-4).AddMinutes(15), null, 1, new(CouponCode: coupon.CouponCode));
        Sale(40, products[0], 1, closed, now.AddDays(-4).AddMinutes(25), job, 0, new(RuleId: promotion.Id));
        Sale(50, products[1], 1, open, now, null, 1, null);
        Sale(60, products[6], 1, open, now, null, 0, null);
        var partialJob = DemoDataExpansion.Id(41, 102);
        using (var exists = Command(c, tx, "select exists(select 1 from studio_jobs where id=$1)", partialJob))
        if (exists.ExecuteScalar() is true)
        {
            Execute(c, tx, """
                insert into studio_financial_events(id,job_id,kind,amount,note,recorded_by,created_at_utc,pricing_snapshot)
                values($1,$2,'Charge',2000,'Demo job charge',$3,$4,$5::jsonb)
                """, Id(80), partialJob, actor, now, NonTaxableCharge(Id(80), 2000m, now));
            JobEvent(Id(81), partialJob, "Payment", 600, now);
            Ledger(Id(81), open, Id(81), partialJob, "Settlement", 600, now, "Demo partial payment");
        }
        var closeTime = now.AddDays(-4).AddHours(1);
        var reconciliation = AccountingStore.Snapshot(c, tx, closed, closeTime, null);
        var counted = reconciliation.ExpectedCash;
        reconciliation = reconciliation with { CountedCash = counted, CashVariance = 0 };
        Execute(c, tx, """
            update studio_register_sessions set closed_at_utc=$2,expected_cash=$3,counted_cash=$3,variance=0,status='Closed',reconciliation=$4::jsonb where id=$1
            """, closed.Id, closeTime, counted, JsonSerializer.Serialize(reconciliation));

        using var quotesInstalled = Command(c, tx, "select to_regclass('studio_quotation_templates') is not null");
        if (quotesInstalled.ExecuteScalar() is true)
        {
            Execute(c, tx, "insert into studio_clients(id,display_name,email,phone) values($1,'Demo commercial customer','commercial@example.invalid','555-0149')", Id(90));
            int ordinal = 0;
            foreach (var status in Enum.GetValues<QuotationStatus>())
            {
                var id = Id(100 + ordinal++);
                var line = new QuotationLine(products[4].Id, products[4].Name, 1);
                var price = PricingEngine.Calculate([StudioPricing.CatalogueLine(config, catalogue, products[4], id, null, 1, date, workspace)], [], "JMD", 2, now);
                var content = new QuotationContent(Id(90), workspace, $"Studio portrait collection · {status}", [line],
                    status == QuotationStatus.Expired ? now.AddDays(-1) : now.AddDays(14), 1200, AppointmentDate: date.AddDays(7),
                    Location: "Demo Reception", Terms: "The quoted rate holds until expiry.", AssignedEmployee: actor);
                bool draftSeries = status is QuotationStatus.Draft or QuotationStatus.Superseded;
                var doc = new QuotationDocument(id, draftSeries ? Id(100) : id, draftSeries ? "Q-DEMO-01" : $"Q-DEMO-{ordinal:D2}",
                    status == QuotationStatus.Draft ? 2 : 1, status != QuotationStatus.Superseded, status, content,
                    new("Demo commercial customer", "commercial@example.invalid", "555-0149"), price, QuotationTemplate.Default,
                    actor, now.AddDays(-3), status == QuotationStatus.Draft ? null : now.AddDays(-2), null,
                    status is QuotationStatus.Accepted or QuotationStatus.Declined or QuotationStatus.ConvertedToBooking ? now.AddDays(-1) : null,
                    "Demo scenario", null, "demo-terms", DiscountAuthority.Cashier, null, 0);
                StudioQuoteStore.StoreCommercial(c, tx, doc);
                if (status == QuotationStatus.ConvertedToBooking)
                {
                    var booking = StudioQuoteStore.ConvertCommercial(c, tx, doc, new(null), "demo-seed", null);
                    StudioQuoteStore.SaveState(c, tx, doc with { BookingId = booking });
                    using var booked = Command(c, tx, "select job_id from studio_frontdesk_requests where id=$1", booking);
                    var bookedJob = (Guid)booked.ExecuteScalar()!;
                    Execute(c, tx, """
                        insert into studio_frontdesk_deposits(id,request_id,amount,currency,provider,reference,recorded_by)
                        values($1,$2,500,'JMD','cash','DEMO-QUOTATION-DEPOSIT',$3)
                        """, Id(91), booking, actor);
                    Ledger(Id(91), open, Id(91), bookedJob, "Deposit", 500m, now, "Demo partial deposit");
                    JobEvent(Id(91), bookedJob, "Deposit", 500m, now);
                }
            }
        }

        PosCatalogItem Product(int number, string code, string name, string category, decimal price, Guid tax, bool inclusive) =>
            new(Id(number), "COMM-DEMO-" + code, name, category, price, true, 0, now, TaxCategoryId: tax, TaxInclusive: inclusive);

        void Sale(int number, PosCatalogItem item, int count, RegisterSession register, DateTimeOffset at, Guid? linkedJob, int refunded, DiscountSelection? discount)
        {
            var id = Id(number);
            var lineId = Id(number + 1);
            var pricing = StudioPricing.Calculate(config,
                [new(StudioPricing.CatalogueLine(config, catalogue, item, lineId, null, count, StudioPricing.BusinessDate(at), workspace), item)],
                discount is null ? [] : [discount], actor, true, null, workspace, at);
            var snapshot = pricing.Snapshot with { CalculatedAt = at };
            if (discount?.CouponCode is not null)
            {
                snapshot = snapshot with { Lines = snapshot.Lines.Select(l => l with
                {
                    Discounts = l.Discounts.Select(d => d with { Input = d.Input with { ApprovedBy = "demo.manager", ApprovalId = id } }).ToArray()
                }).ToArray() };
            }
            var priced = snapshot.Lines.Single();
            var charged = decimal.Round(priced.Total / count, 2, MidpointRounding.AwayFromZero);
            Execute(c, tx, """
                insert into studio_pos_sales(id,reference_type,reference_id,created_at_utc,submitted_at_utc,completed_at_utc,
                    cashier_user_id,terminal_id,status,financial_event_posted,pricing_snapshot,pricing_workspace_id,pricing_register_id)
                values($1,$2,$3,$4,$4,$4,$5,$6,2,$7,$8::jsonb,$9,$10)
                """, id, linkedJob.HasValue ? "StudioJob" : "WalkIn", linkedJob?.ToString("D") ?? $"demo-{number}", at, actor,
                register.TerminalId, linkedJob.HasValue, JsonSerializer.Serialize(snapshot, PricingConfigurationStore.Json), workspace, register.Id);
            Execute(c, tx, "insert into studio_pos_sale_lines(id,sale_id,code,description,unit_price,quantity,line_total) values($1,$2,$3,$4,$5,$6,$7)", lineId, id, item.Code, item.Name, charged, count, priced.Total);
            Aegis.Studio.Web.Production.CatalogWorkOrders.SnapshotLine(c, tx, lineId, item, priced.Net / count, null, [new(item, null, 1)]);
            var methods = number == 60
                ? new[] { (TenderKind.Cash, 50m), (TenderKind.Card, 100m), (TenderKind.BankTransfer, priced.Total - 150m) }
                : [(TenderKind.Cash, priced.Total)];
            int paymentIndex = 0;
            foreach (var (method, amount) in methods)
            {
                var paymentId = Id(number + 2 + paymentIndex++);
                var reference = $"DEMO-{number}-{method}";
                Execute(c, tx, "insert into studio_pos_tenders(id,sale_id,kind,amount,reference) values($1,$2,$3,$4,$5)",
                    paymentId, id, (int)method, amount, reference);
                Ledger(paymentId, register, id, linkedJob, "Sale", amount, at, reference, method);
            }
            if (linkedJob.HasValue) JobEvent(id, linkedJob.Value, "POS Sale", priced.Total, at);
            if (discount?.CouponCode is not null)
            {
                Execute(c, tx, "insert into studio_discount_approvals(sale_id,applied_by,required_level,approved_by,approved_at) values($1,$2,2,$3,$4)",
                    id, actor, "demo.manager", at);
                Execute(c, tx, "insert into studio_discount_redemptions(sale_id,rule_id,redeemed_at) values($1,$2,$3)", id, coupon.Id, at);
            }
            if (refunded == 0) return;
            var refundId = Id(number + 3);
            var reversal = PricingEngine.Reverse(priced, 0, refunded, 2);
            var value = reversal.Sum(p => p.Total);
            Execute(c, tx, "insert into studio_pos_refunds(id,sale_id,reason,created_at_utc) values($1,$2,'Demo customer return',$3)", refundId, id, at);
            Execute(c, tx, """
                insert into studio_pos_refund_lines(id,refund_id,sale_line_id,unit_price,quantity,line_total,pricing_reversal)
                values($1,$2,$3,$4,$5,$6,$7::jsonb)
                """, Id(number + 4), refundId, lineId, charged, refunded, value, JsonSerializer.Serialize(reversal, PricingConfigurationStore.Json));
            Execute(c, tx, "insert into studio_pos_refund_tenders(id,refund_id,kind,amount,reference) values($1,$2,0,$3,'Demo cash return')",
                Id(number + 5), refundId, value);
            Ledger(Id(number + 5), register, refundId, linkedJob, "SaleRefund", -value, at, "Demo cash refund");
        }

        void Ledger(Guid id, RegisterSession register, Guid source, Guid? linkedJob, string kind, decimal amount, DateTimeOffset at, string? note, TenderKind method = TenderKind.Cash) =>
            Execute(c, tx, """
                insert into studio_register_entries(id,session_id,source_id,job_id,kind,tender,amount,actor,posted_at_utc,business_date,reason)
                values($1,$2,$3,$4,$5,$11,$6,$7,$8,$9,$10)
                """, id, register.Id, source, linkedJob, kind, amount, actor, at, StudioPricing.BusinessDate(at), note, (int)method);

        void JobEvent(Guid id, Guid jobId, string kind, decimal amount, DateTimeOffset at) => Execute(c, tx, """
            insert into studio_financial_events(id,job_id,kind,amount,note,recorded_by,created_at_utc,payment_method)
            values($1,$2,$3,$4,'Demo commercial record',$5,$6,'Cash')
            """, id, jobId, kind, amount, actor, at);
    }
}
