using Aegis.Studio.Web.Messaging.WhatsApp;
using System.Security.Claims;
using Aegis.Studio.Web.Crm;
using Aegis.Studio.Web.Finance;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Pos;
using Aegis.Studio.Web.Scheduling;
using Aegis.Studio.Web.Workflow;
using static Aegis.Studio.Web.Finance.FinancialPermissions;

namespace Aegis.Studio.Web.FrontDesk;

public sealed record QuotationEdit(QuotationContent Content, long Version);

public static class QuotationEndpoints
{
    public static void MapStudioQuotations(this WebApplication app)
    {
        var group = app.MapGroup("/api/frontdesk/quotations").RequireAuthorization();
        group.MapGet("", (ClaimsPrincipal user, StudioDatabase db, Guid? clientId) => PricingEndpoints.Run(() =>
        {
            var access = new CrmAccess(db, user);
            access.Demand(CrmPermissions.Financials);
            if (clientId.HasValue) access.Client(clientId.Value, CrmPermissions.Financials);
            var quotes = new StudioQuoteStore(db).ListCommercial(access.Workspaces, clientId);
            return Results.Ok(quotes.Where(q => Visible(access, q)));
        }));
        group.MapGet("/templates", (ClaimsPrincipal user, StudioDatabase db) => Has(db, user, CreateQuotes) ||
            Has(db, user, EditQuotes) || Has(db, user, ReviseQuotes) ? Results.Ok(new StudioQuoteStore(db).Templates()) : Results.Forbid());
        group.MapPost("", (QuotationContent content, ClaimsPrincipal user, StudioDatabase db) => PricingEndpoints.Run(() =>
        {
            Demand(db, user, CreateQuotes);
            Scope(db, user, content);
            var saved = Save(db, user, content);
            return Results.Created($"/api/frontdesk/quotations/{saved.Id:D}", saved);
        }));
        group.MapPut("/{id:guid}", (Guid id, QuotationEdit request, ClaimsPrincipal user, StudioDatabase db) =>
            Edit(db, user, id, request, false));
        group.MapPost("/{id:guid}/revise", (Guid id, QuotationEdit request, ClaimsPrincipal user, StudioDatabase db) =>
            Edit(db, user, id, request, true));
        group.MapGet("/{id:guid}", (Guid id, ClaimsPrincipal user, StudioDatabase db, StudioWhatsAppSettings whatsapp) => PricingEndpoints.Run(() =>
        {
            var store = new StudioQuoteStore(db);
            var quote = store.GetCommercial(id);
            var access = Scope(db, user, quote.Content);
            return Results.Ok(new { Quote = quote, Revisions = store.ListCommercial(access.Workspaces, series: quote.SeriesId),
                Communications = store.Communications(id), canWhatsApp = whatsapp.RealEnabled });
        }));
        group.MapGet("/{id:guid}/pdf", (Guid id, ClaimsPrincipal user, StudioDatabase db, IWebHostEnvironment env) =>
            PricingEndpoints.Run(() =>
            {
                var quote = new StudioQuoteStore(db).GetCommercial(id);
                Scope(db, user, quote.Content);
                return Pdf(quote, env);
            }));
        group.MapPost("/{id:guid}/whatsapp", (Guid id, StudioWhatsAppConversations.WorkflowRequest request,
            ClaimsPrincipal user, StudioDatabase db, IWebHostEnvironment env, StudioWhatsAppConversations whatsapp,
            CancellationToken token) => StudioWhatsAppConversations.ExecuteWorkflow(async () =>
        {
            Demand(db, user, SendQuotes);
            var quote = new StudioQuoteStore(db).GetCommercial(id);
            Scope(db, user, quote.Content);
            if (!quote.Current || request.EditVersion != quote.EditVersion ||
                quote.Status is not (QuotationStatus.Issued or QuotationStatus.AwaitingAcceptance) ||
                quote.Content.ExpiresAt <= DateTimeOffset.UtcNow)
                throw new ArgumentException("Select the current issued quotation before sending it.");
            string subject = $"Quotation {quote.Reference}";
            Guid messageId = await whatsapp.QueueWorkflowAsync(new(request.RequestId, quote.Content.ClientId, quote.Content.WorkspaceId,
                null, "Quotation", subject, $"Hello {quote.Customer.Name}, your {subject} is attached.",
                QuotationPdf.Render(quote, env.WebRootPath), $"{quote.Reference}-R{quote.Revision}.pdf", QuotationId: quote.Id), user, token);
            return Results.Ok(new { messageId, status = "Queued" });
        }));
        group.MapPost("/{id:guid}/approve", (Guid id, QuotationDecision decision, ClaimsPrincipal user, StudioDatabase db) =>
            PricingEndpoints.Run(() =>
            {
                Demand(db, user, ApproveDiscounts);
                var store = new StudioQuoteStore(db);
                Scope(db, user, store.GetCommercial(id).Content);
                var version = decision.EditVersion ?? throw new ArgumentException("Refresh and select the quotation revision.");
                return Results.Ok(store.ApproveCommercial(id, WorkflowStore.Name(user), RegisterEndpoints.CanManage(user, db), version, user.IsInRole(StudioRoleNames.Administrator)));
            }));
        group.MapPost("/{id:guid}/actions/{action}", (Guid id, string action, QuotationDecision decision,
            ClaimsPrincipal user, StudioDatabase db, IConfiguration config, ScheduleStore schedule) => PricingEndpoints.Run(() =>
        {
            if (!action.All(char.IsAsciiLetter) || !Enum.TryParse<QuotationAction>(action, true, out var command))
                throw new ArgumentException("Unknown quotation action.");
            Demand(db, user, command switch
            {
                QuotationAction.Issue or QuotationAction.Send or QuotationAction.Resend => SendQuotes,
                QuotationAction.Accept or QuotationAction.Decline => AcceptQuotes,
                QuotationAction.Cancel => CancelQuotes,
                QuotationAction.Convert => ConvertQuotes,
                _ => throw new ArgumentException("Unknown quotation action.")
            });
            var store = new StudioQuoteStore(db);
            var quote = store.GetCommercial(id);
            Scope(db, user, quote.Content);
            if (decision.EditVersion is null) throw new ArgumentException("Refresh and select the quotation revision.");
            return Results.Ok(store.Act(id, command, decision, WorkflowStore.Name(user), config["PublicSite:BaseUrl"], schedule));
        }));

        var templates = app.MapGroup("/api/admin/quotation-templates").RequireAuthorization(policy => policy.RequireRole(StudioRoleNames.Administrator));
        templates.MapGet("", (StudioDatabase db) => Results.Ok(new StudioQuoteStore(db).Templates()));
        templates.MapPost("", (QuotationTemplate template, ClaimsPrincipal user, StudioDatabase db) =>
            PricingEndpoints.Run(() => Results.Ok(new StudioQuoteStore(db).SaveTemplate(template, WorkflowStore.Name(user)))));

        var publicQuote = app.MapGroup("/api/public/v1/quotations").AllowAnonymous();
        publicQuote.MapGet("", (HttpContext context, StudioDatabase db) => Public(context, db, quote => Results.Ok(PublicView(quote))));
        publicQuote.MapGet("/pdf", (HttpContext context, StudioDatabase db, IWebHostEnvironment env) => Public(context, db, q => Pdf(q, env)));
        publicQuote.MapPost("/decision", (HttpContext context, StudioDatabase db, PublicQuotationDecision request) =>
            Public(context, db, q =>
            {
                if (request.Decision is not ("accept" or "decline")) throw new ArgumentException("Select accept or decline.");
                var acted = new StudioQuoteStore(db).Act(q.Id, request.Decision == "accept" ? QuotationAction.Accept : QuotationAction.Decline,
                    new(null), "Customer", null, publicToken: Token(context));
                return Results.Ok(PublicView(acted));
            }));
    }

    private static bool Visible(CrmAccess access, QuotationDocument quote)
    {
        try { access.Client(quote.Content.ClientId, CrmPermissions.Financials); return true; }
        catch (KeyNotFoundException) { return false; }
    }

    private static void Demand(StudioDatabase db, ClaimsPrincipal user, string permission)
    {
        if (!Has(db, user, permission)) throw new UnauthorizedAccessException();
    }

    private static CrmAccess Scope(StudioDatabase db, ClaimsPrincipal user, QuotationContent content)
    {
        var access = new CrmAccess(db, user);
        access.Workspace(content.WorkspaceId);
        access.Client(content.ClientId, CrmPermissions.Financials);
        return access;
    }

    private static QuotationDocument Save(StudioDatabase db, ClaimsPrincipal user, QuotationContent content,
        Guid? id = null, long? version = null, bool revise = false) =>
        new StudioQuoteStore(db).SaveCommercial(content, WorkflowStore.Name(user), Has(db, user, OverridePricing), Has(db, user, ApplyDiscounts),
            id, version, revise);

    private static IResult Edit(StudioDatabase db, ClaimsPrincipal user, Guid id, QuotationEdit request, bool revise) =>
        PricingEndpoints.Run(() =>
        {
            Demand(db, user, revise ? ReviseQuotes : EditQuotes);
            Scope(db, user, new StudioQuoteStore(db).GetCommercial(id).Content);
            return Results.Ok(Save(db, user, request.Content, id, request.Version, revise));
        });

    private static string Token(HttpContext context) => context.Request.Headers.Authorization.ToString() is string h &&
        h.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase) ? h[7..] : "";

    private static IResult Public(HttpContext context, StudioDatabase db, Func<QuotationDocument, IResult> action)
    {
        context.Response.Headers.CacheControl = "no-store";
        context.Response.Headers["Referrer-Policy"] = "no-referrer";
        return PricingEndpoints.Run(() => action(new StudioQuoteStore(db).FromToken(Token(context))));
    }

    private static object PublicView(QuotationDocument q) => new
    {
        q.Reference, q.Revision, q.Status, Customer = q.Customer.Name, q.Content.Title, q.Content.ExpiresAt, q.IssuedAt,
        q.Content.AppointmentDate, q.Content.StartsAt, q.Content.Location, q.Content.Terms, q.Content.CustomerNotes,
        q.Template.Instructions, q.Content.Deposit, q.Pricing.Currency, q.Pricing.Original, q.Pricing.Discount,
        q.Pricing.Net, q.Pricing.Tax, q.Pricing.Total,
        Lines = q.Pricing.Lines.Select((l, i) => new { q.Content.Lines[i].Description, l.UnitPrice, l.Quantity, l.Discount, l.Net, l.Tax, l.Total }),
        Taxes = q.Pricing.Lines.SelectMany(l => l.Components).GroupBy(c => new { c.Tax.Rate, c.Tax.RateName, c.Tax.Treatment })
            .Select(g => new { g.Key.Rate, g.Key.RateName, g.Key.Treatment, Net = g.Sum(x => x.Net), Tax = g.Sum(x => x.TaxAmount) })
    };

    private static IResult Pdf(QuotationDocument q, IWebHostEnvironment env) =>
        Results.File(QuotationPdf.Render(q, env.WebRootPath), "application/pdf", $"{q.Reference}-R{q.Revision}.pdf");

    private sealed record PublicQuotationDecision(string Decision);
}
