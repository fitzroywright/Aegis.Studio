using System.Net;
using System.Security.Claims;
using Aegis.Studio.Web.Scheduling;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Aegis.Pos.Core;
using Aegis.Studio.Domain.Pricing;
using Aegis.Studio.Web.Crm;
using Aegis.Studio.Web.Finance;
using Aegis.Studio.Web.FrontDesk;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Pos;
using Npgsql;
using Xunit;

namespace Aegis.Studio.Web.Tests;

public sealed class CommercialFinanceTests
{
    private static DateOnly Today => StudioPricing.BusinessDate(DateTimeOffset.UtcNow);

    [Fact]
    public void EffectiveRatesSelectLocationsAndRejectOverlaps()
    {
        Guid category = Guid.NewGuid(), location = Guid.NewGuid();
        var current = new StudioTaxRate(Guid.NewGuid(), category, "T", "Current", null, 10, Today.AddDays(-10), Today, true);
        var future = current with { Id = Guid.NewGuid(), Name = "Future", Percent = 11, StartsOn = Today.AddDays(1), EndsOn = null };
        var local = current with { Id = Guid.NewGuid(), Name = "Local", Percent = 12, WorkspaceId = location };
        var config = PricingConfiguration.Default with { Tax = new(true, category, false, [new(category, "Standard", TaxTreatment.Taxable)], [current, future, local]) };
        config.Validate();
        var product = new PosCatalogItem(Guid.NewGuid(), "P", "Print", "Print", 100, true, 0, DateTimeOffset.UtcNow);
        Assert.Equal(current.Id, config.ResolveTax(product, Today, null).RateId);
        Assert.Equal(future.Id, config.ResolveTax(product, Today.AddDays(1), location).RateId);
        Assert.Equal(local.Id, config.ResolveTax(product, Today, location).RateId);
        Assert.Throws<ArgumentException>(() => (config with { Tax = config.Tax with { Rates = [current, future with { StartsOn = Today }] } }).Validate());
    }

    [Fact]
    public void DiscountRulesRejectInvalidEligibilityAndRequireApproval()
    {
        Guid item = Guid.NewGuid(), ruleId = Guid.NewGuid();
        var rule = new StudioDiscountRule(ruleId, "Promotion", null, DiscountPurpose.Promotion, DiscountKind.Percentage,
            10, Today.AddDays(-2), Today.AddDays(2), true, Items: [item], Stackable: false, Authority: DiscountAuthority.Supervisor);
        var config = PricingConfiguration.Default with { Rules = [rule], Limits = new(new(0, 0), new(25, 500), new(100, 10000)) };
        var product = new PosCatalogItem(item, "P", "Print", "Print", 100, true, 0, DateTimeOffset.UtcNow);
        StudioPriceLine[] lines = [new(new(Guid.NewGuid(), 100, 1, new(TaxTreatment.Exempt)), product)];
        var selections = new DiscountSelection[] { new(RuleId: ruleId) };
        Assert.Throws<UnauthorizedAccessException>(() => StudioPricing.Calculate(config, lines, selections, "cashier", false, null, null, DateTimeOffset.UtcNow));
        Assert.Throws<ArgumentException>(() => StudioPricing.Calculate(config, lines, [new(CouponCode: "not valid")], "cashier", true, null, null, DateTimeOffset.UtcNow));
        Assert.Throws<ArgumentException>(() => StudioPricing.Calculate(config, lines, selections, "cashier", true, null, null, DateTimeOffset.UtcNow.AddDays(5)));
        Assert.Throws<ArgumentException>(() => StudioPricing.Calculate(config, lines,
            [selections[0], new(Kind: DiscountKind.FixedAmount, Value: 1, Reason: "Price match")], "cashier", true, null, null, DateTimeOffset.UtcNow));
        Assert.Equal(DiscountAuthority.Supervisor, StudioPricing.Calculate(config, lines, selections, "cashier", true, null, null, DateTimeOffset.UtcNow).Authority);
    }

    [StudioPostgresFact]
    public void DiscountApprovalCouponLimitRefundReceiptAndLedgerUsePersistedPricing()
    {
        using var fixture = new IntegratedWorkflowTests.WorkflowContext();
        var db = fixture.Database;
        var categories = PricingConfiguration.Default.Tax.Categories;
        var rate = new StudioTaxRate(Guid.NewGuid(), categories[0].Id, "TX", "Original tax", null, 10, Today.AddDays(-1), null, true, fixture.Workspace);
        var coupon = new StudioDiscountRule(Guid.NewGuid(), "Retail coupon", null, DiscountPurpose.Coupon, DiscountKind.FixedAmount,
            10, Today, null, true, "PRINT10", UsageLimit: 1, Authority: DiscountAuthority.Supervisor);
        var config = new PricingConfigurationStore(db);
        config.Update(config.Get().Revision, current => current with
        {
            Tax = new(true, null, false, categories, [rate]),
            Rules = [coupon],
            Limits = new(new(0, 0), new(50, 100), new(100, 1000))
        }, "admin");
        var item = new PosCatalogStore(db).Save(new("TEST-PRINT", "Print", "Print", 100, TaxCategoryId: rate.CategoryId, DiscountEligible: true));
        fixture.Accounting.SaveTerminal(new("StudioWeb", true, fixture.Workspace));
        var register = fixture.Accounting.OpenRegister("StudioWeb", "cashier", 100);
        var studio = new StudioStore(db, new WorkspaceStore(db));
        var pos = new StudioPosStore(db, new PosAuditStore(db));
        var request = new CreateStudioSaleRequest([new(item.Code, item.Name, 0, 2, CatalogItemId: item.Id)], Guid.NewGuid(),
            Discounts: [new(CouponCode: "print10")]);
        var sale = pos.Create(null, request, studio, "cashier", walkInLaunch: Guid.NewGuid(), allowDiscount: true);
        var tender = new CompleteStudioSaleRequest([new(TenderKind.Cash, 209, null)], "StudioWeb");
        Assert.Equal(209m, sale.Total);
        Assert.Throws<InvalidOperationException>(() => pos.Complete(sale.Id, tender, "cashier"));
        Assert.Throws<UnauthorizedAccessException>(() => pos.ApproveDiscount(sale.Id, "cashier", true));
        Assert.Equal("supervisor", pos.ApproveDiscount(sale.Id, "supervisor", false).ApprovedBy);
        var completed = pos.Complete(sale.Id, tender, "cashier");
        Assert.Equal(completed.Id, pos.Complete(sale.Id, tender, "cashier").Id);
        var next = pos.Create(null, request with { ClientRequestId = Guid.NewGuid() }, studio, "cashier", walkInLaunch: Guid.NewGuid(), allowDiscount: true);
        Assert.Equal("cashier", pos.ApproveDiscount(next.Id, "cashier", false, administrator: true).ApprovedBy);
        Assert.Throws<InvalidOperationException>(() => pos.Complete(next.Id, tender, "cashier"));
        config.Update(config.Get().Revision, current => current with { Tax = current.Tax with { Rates = [rate with { Percent = 30 }] } }, "admin");
        var snapshot = pos.GetPricing(sale.Id)!;
        Assert.Equal(19m, snapshot.Tax);
        Assert.Equal("supervisor", Assert.Single(snapshot.Lines.Single().Discounts).Input.ApprovedBy);
        var receipt = new PosReceiptStore(db).GetOrCreate(completed, null, "cashier");
        Assert.Equal(19m, receipt.Pricing!.Tax);
        Assert.Equal(0, receipt.Balance);

        var one = new RefundStudioSaleLineRequest(completed.Lines.Single().Id, 0, 1);
        var preview = pos.PreviewRefund(sale.Id, [one]);
        Assert.Equal(9.5m, preview.Tax);
        Assert.Equal(5m, preview.Discount);
        Assert.Equal(104.5m, preview.Total);
        var requestRefund = new RefundStudioSaleRequest([one], preview.Tenders, "First print", Guid.NewGuid());
        var queued = pos.RequestRefund(sale.Id, requestRefund, "cashier");
        Assert.Throws<UnauthorizedAccessException>(() => pos.DecideRefund(queued.Id, "cashier", true, "Reviewed"));
        pos.DecideRefund(queued.Id, "manager", true, "Reviewed");
        pos.ExecuteRefund(queued.Id, "cashier", false);
        Assert.Throws<ArgumentException>(() => pos.PreviewRefund(sale.Id, [one with { Quantity = 2 }]));

        var summary = fixture.Accounting.GetReport(Today);
        Assert.Equal(209m, summary.GrossSales);
        Assert.Equal(104.5m, summary.SalesRefunds);
        Assert.Equal(19m, summary.Financials!.TaxCollected);
        Assert.Equal(9.5m, summary.Financials.TaxReversed);
        var report = new FinancialReports(db).Create("tax", "summary",
            new(Today, Today, null, register.Id, null, null, null, null, null, null, null, null), Administrator);
        Assert.Equal(9.5m, report.Totals["Net tax"]);
        Assert.Equal(209m, report.Totals["Customer charges"]);
    }

    [Fact]
    public void QuotationPdfEmbedsTextFontWithoutAWebRoot()
    {
        var now = DateTimeOffset.UtcNow;
        var content = new QuotationContent(Guid.NewGuid(), Guid.NewGuid(), "Portrait quotation", [], now.AddDays(14), 0);
        var quotation = new QuotationDocument(Guid.NewGuid(), Guid.NewGuid(), "Q-TEST-001", 2, true,
            QuotationStatus.Draft, content, new("Anderson family", null, null), new("JMD", 2, now, []),
            QuotationTemplate.Default, "cashier", now, null, null, null, null, null, null, DiscountAuthority.Cashier, null, 1);

        string pdf = System.Text.Encoding.Latin1.GetString(QuotationPdf.Render(quotation, AppContext.BaseDirectory));
        Assert.StartsWith("%PDF-", pdf);
        Assert.Contains("/FontFile2", pdf);
        Assert.Contains("/ToUnicode", pdf);
    }

    [StudioPostgresFact]
    public void QuotationRevisionsPublicAcceptanceAndConversionAreIdempotent()
    {
        using var fixture = new IntegratedWorkflowTests.WorkflowContext();
        var db = fixture.Database;
        var bookings = new FrontDeskBookingRequestStore(db);
        bookings.EnsureSchema();
        var quotes = new StudioQuoteStore(db);
        quotes.Migrate();
        quotes.Migrate();
        new GlobalOperationalRoleStore(db).EnsureSchema();
        new StudioEmployeeDirectoryStore(db).EnsureSchema();
        Aegis.Studio.Web.Workflow.WorkflowSchema.Ensure(db);
        CrmStore.Migrate(db);
        using (var workspace = new NpgsqlCommand("update studio_workspaces set email_address='studio@example.test' where id=$1", fixture.Connection))
        {
            workspace.Parameters.AddWithValue(fixture.Workspace);
            workspace.ExecuteNonQuery();
        }
        var client = new StudioClientStore(db).Save(null, new("Studio customer", "client@example.test", "555-0100"));
        var item = new PosCatalogStore(db).Save(new("TEST-BOOKING", "Portrait appointment", "Service", 150));
        var draft = quotes.SaveCommercial(new(client.Id, fixture.Workspace, "Portrait quotation", [new(item.Id, "", 2)],
            DateTimeOffset.UtcNow.AddDays(7), 100, AppointmentDate: Today.AddDays(10), Terms: "Terms A", InternalNotes: "Staff only"),
            "cashier", false, false);
        Assert.Equal(QuotationStatus.Draft, draft.Status);
        Assert.Throws<InvalidOperationException>(() => quotes.Act(draft.Id, QuotationAction.Accept, new("Phone"), "cashier", null));
        var issued = quotes.Act(draft.Id, QuotationAction.Send, new(null), "cashier", "https://studio.example/");
        var firstToken = Token(fixture.Connection, issued.Id);
        Assert.Equal(issued.Id, quotes.FromToken(firstToken).Id);
        Assert.Throws<KeyNotFoundException>(() => quotes.FromToken(new string('0', 64)));
        var revision = quotes.SaveCommercial(issued.Content with { Terms = "Terms B" }, "cashier", false, false,
            issued.Id, issued.EditVersion, revise: true);
        Assert.Equal(issued.Reference, revision.Reference);
        Assert.Equal(2, revision.Revision);
        Assert.Equal(QuotationStatus.Superseded, quotes.GetCommercial(issued.Id).Status);
        Assert.Throws<KeyNotFoundException>(() => quotes.FromToken(firstToken));
        var sent = quotes.Act(revision.Id, QuotationAction.Send, new(null), "cashier", "https://studio.example/",
            waitForPublication: true);
        var token = Token(fixture.Connection, sent.Id);
        var publication = Assert.Single(quotes.QuotationPublications("https://studio.example"));
        Assert.Equal(sent.Id, publication.Quote.Id);
        Assert.NotNull(publication.GrantHash);
        string DeliveryStatus()
        {
            using var command = new NpgsqlCommand("""
                select e.status from studio_quotation_deliveries d join studio_outbound_email e on e.id=d.delivery_id
                where d.quotation_id=$1
                """, fixture.Connection);
            command.Parameters.AddWithValue(sent.Id);
            return Assert.IsType<string>(command.ExecuteScalar());
        }
        Assert.Equal("WaitingForQuotationPublication", DeliveryStatus());
        quotes.ConfirmQuotationPublication("https://studio.example", publication);
        Assert.Equal("Pending", DeliveryStatus());
        var decision = new WebsiteQuotationDecision(Guid.NewGuid(), sent.SeriesId, sent.Id, sent.Revision,
            sent.EditVersion, publication.GrantHash!, "accept");
        Assert.Throws<InvalidOperationException>(() => quotes.ApplyWebsiteDecision(decision with { GrantHash = new string('0', 64) }));
        Assert.Throws<InvalidOperationException>(() => quotes.ApplyWebsiteDecision(decision with { Revision = 1 }));
        var accepted = quotes.ApplyWebsiteDecision(decision);
        var duplicate = quotes.ApplyWebsiteDecision(decision);
        Assert.Equal(accepted.DecisionAt, duplicate.DecisionAt);
        Assert.Equal("Secure quotation link", duplicate.DecisionMethod);
        Assert.NotEmpty(accepted.TermsVersion!);
        Assert.Throws<InvalidOperationException>(() => quotes.Act(sent.Id, QuotationAction.Decline, new(null), "Customer", null, publicToken: token));

        new PosCatalogStore(db).Save(new(item.Code, item.Name, item.Category, 500), item.Id);
        var schedule = new ScheduleStore(db, new ConfigurationBuilder().Build());
        var resource = schedule.SaveResource(new("Demo camera room", "Studio"));
        var start = DateTimeOffset.UtcNow.AddDays(8);
        var end = start.AddHours(1);
        schedule.Create(new(null, null, "Occupied studio", start, end, "Studio", "Scheduled", null, [resource.Id]));
        var conflict = new QuotationDecision(null, StartsAt: start, EndsAt: end, ResourceIds: [resource.Id]);
        Assert.Throws<ArgumentException>(() => quotes.Act(accepted.Id, QuotationAction.Convert, conflict, "cashier", null, schedule));
        var converted = quotes.Act(accepted.Id, QuotationAction.Convert, new(null), "cashier", null);
        Assert.Equal(converted.BookingId, quotes.Act(accepted.Id, QuotationAction.Convert, new(null), "cashier", null).BookingId);
        var booking = Assert.Single(bookings.GetAll());
        Assert.Equal("Pending", booking.Status);
        Assert.Equal(300m, booking.Request.AgreedPricing!.Total);
        Assert.Equal(item.Id, Assert.Single(booking.Request.AgreedLines!).CatalogItemId);
        Assert.Equal(100m, booking.Request.RequiredDeposit);
        Assert.Equal(accepted.Id, booking.Request.QuotationId);
        Assert.Throws<KeyNotFoundException>(() => quotes.FromToken(token));

        fixture.OpenRegister("StudioWeb", "cashier", 200);
        var payment = bookings.RecordDeposit(booking.Id, new(100, "JMD", "Cash", "DEPOSIT-001"), "cashier");
        Assert.Equal(100, payment.RecordedDeposit);
        var bookingCharges = new FinancialReports(db).Create("sales", "bookings",
            new(Today, Today, fixture.Workspace, null, null, item.Id, null, null, null, null, client.Id, null), Administrator);
        Assert.Equal(300m, bookingCharges.Totals["Customer charges"]);
        Assert.Equal(100m, bookingCharges.Totals["Payments net of reversals"]);
        Assert.Null(Assert.Single(bookingCharges.Rows)[8]);
        var summary = fixture.Accounting.GetReport(Today);
        Assert.Equal(100m, summary.Deposits);
        Assert.Equal(0, summary.GrossSales);
    }

    [StudioPostgresFact]
    public async Task ReportEndpointsApplyViewAndExportPermissionsAndDateFilters()
    {
        using var fixture = new IntegratedWorkflowTests.WorkflowContext();
        var db = fixture.Database;
        var roles = new GlobalOperationalRoleStore(db);
        roles.EnsureSchema();
        var viewRole = roles.CreateRole(new("Tax Report Reviewer", null, [FinancialPermissions.TaxReports]));
        roles.SaveMember(viewRole.Id, new("reviewer", "Tax reviewer", true));
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseKestrel().UseUrls("http://127.0.0.1:0");
        builder.Services.AddSingleton(db);
        builder.Services.AddAuthentication(CookieAuthenticationDefaults.AuthenticationScheme).AddCookie(options =>
        {
            options.Events.OnRedirectToAccessDenied = context =>
            {
                context.Response.StatusCode = 403;
                return Task.CompletedTask;
            };
        });
        builder.Services.AddAuthorization();
        await using var app = builder.Build();
        app.Use(async (context, next) =>
        {
            context.User = context.Request.Headers["X-Test-User"] == "admin" ? Administrator
                : new(new ClaimsIdentity([new(ClaimTypes.Name, "reviewer")], "test"));
            await next();
        });
        app.UseAuthorization();
        app.MapFinancialReports();
        await app.StartAsync();
        using var reviewer = new HttpClient { BaseAddress = new Uri(app.Urls.Single()) };
        Assert.Equal(HttpStatusCode.OK, (await reviewer.GetAsync("/api/reports/commercial/tax/summary?from=2026-01-01&to=2026-01-31")).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await reviewer.GetAsync("/api/reports/commercial/tax/summary?from=2026-02-01&to=2026-01-31")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await reviewer.GetAsync("/api/reports/commercial/discounts/summary")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await reviewer.GetAsync("/api/reports/commercial/tax/summary?format=xlsx")).StatusCode);
        reviewer.DefaultRequestHeaders.Add("X-Test-User", "admin");
        var export = await reviewer.GetAsync("/api/reports/commercial/tax/summary?format=xlsx");
        Assert.Equal(HttpStatusCode.OK, export.StatusCode);
        Assert.Equal("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", export.Content.Headers.ContentType!.MediaType);
        Assert.Equal(new byte[] { 0x50, 0x4B }, (await export.Content.ReadAsByteArrayAsync())[..2]);
    }

    [Fact]
    public void ExpiredAndSupersededQuotationsCannotBeAccepted()
    {
        Assert.Throws<InvalidOperationException>(() => StudioQuoteStore.Transition(QuotationStatus.Expired, QuotationAction.Accept));
        Assert.Throws<InvalidOperationException>(() => StudioQuoteStore.Transition(QuotationStatus.Superseded, QuotationAction.Convert));
        Assert.Equal(QuotationStatus.Declined, StudioQuoteStore.Transition(QuotationStatus.AwaitingAcceptance, QuotationAction.Decline));
    }

    [Fact]
    public void StudioAdministratorHasAllCommercialPermissions()
    {
        foreach (var permission in FinancialPermissions.All)
            Assert.True(FinancialPermissions.Has(null!, Administrator, permission));
    }

    private static ClaimsPrincipal Administrator => new(new ClaimsIdentity([new(ClaimTypes.Name, "admin"),
        new(ClaimTypes.Role, StudioRoleNames.Administrator)], "test"));

    private static string Token(NpgsqlConnection c, Guid quote)
    {
        using var q = new NpgsqlCommand("""
            select e.body from studio_quotation_deliveries d join studio_outbound_email e on e.id=d.delivery_id where d.quotation_id=$1 order by e.created_at_utc desc limit 1
            """, c);
        q.Parameters.AddWithValue(quote);
        string body = (string)q.ExecuteScalar()!;
        return body.Split("/quotation/#")[1][..64];
    }
}
