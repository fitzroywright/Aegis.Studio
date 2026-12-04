using System.Security.Claims;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Pos;
using Aegis.Studio.Web.Workflow;
using static Aegis.Studio.Web.Finance.FinancialPermissions;

namespace Aegis.Studio.Web.Finance;

public sealed record TaxSettingsRequest(long Revision, TaxSettings Tax);
public sealed record DiscountRulesRequest(long Revision, StudioDiscountRule[] Rules);
public sealed record DiscountLimitsRequest(long Revision, DiscountLimits Limits);
public sealed record SalePreviewRequest(Guid? JobId, CreateStudioSaleRequest Sale);

public static class PricingEndpoints
{
    public static void MapStudioPricing(this WebApplication app)
    {
        app.MapGet("/api/finance/permissions", (ClaimsPrincipal user, StudioDatabase db) =>
            Results.Ok(All.Concat([Crm.CrmPermissions.Financials, Crm.CrmPermissions.Send, Crm.CrmPermissions.Create]).Where(permission => Has(db, user, permission)).ToArray())).RequireAuthorization();
        var admin = app.MapGroup("/api/admin/taxes-discounts").RequireAuthorization();
        admin.MapGet("", (ClaimsPrincipal user, StudioDatabase db) =>
            Has(db, user, ManageTax) || Has(db, user, ManageDiscounts) || Has(db, user, ManagePromotions)
                ? Results.Ok(new PricingConfigurationStore(db).Get()) : Results.Forbid());
        admin.MapPut("/tax", (TaxSettingsRequest request, ClaimsPrincipal user, StudioDatabase db) =>
            Change(db, user, ManageTax, request.Revision, current => current with { Tax = request.Tax }));
        admin.MapPut("/discounts", (DiscountRulesRequest request, ClaimsPrincipal user, StudioDatabase db) =>
            Change(db, user, ManageDiscounts, request.Revision, current => ReplaceRules(current, request.Rules, false)));
        admin.MapPut("/promotions", (DiscountRulesRequest request, ClaimsPrincipal user, StudioDatabase db) =>
            Change(db, user, ManagePromotions, request.Revision, current => ReplaceRules(current, request.Rules, true)));
        admin.MapPut("/limits", (DiscountLimitsRequest request, ClaimsPrincipal user, StudioDatabase db) =>
            Change(db, user, ManageDiscounts, request.Revision, current => current with { Limits = request.Limits }));

        var finance = app.MapGroup("/api/finance").RequireAuthorization();
        finance.MapGet("/discount-options", (ClaimsPrincipal user, StudioDatabase db) =>
        {
            if (!Has(db, user, ApplyDiscounts)) return Results.Forbid();
            var date = StudioPricing.BusinessDate(DateTimeOffset.UtcNow);
            return Results.Ok(new PricingConfigurationStore(db).Get().Rules
                .Where(r => r.Active && r.CouponCode is null && r.StartsOn <= date && (r.EndsOn is null || r.EndsOn >= date))
                .OrderByDescending(r => r.Priority).Select(r => new { r.Id, r.Name, r.Purpose }));
        });
        finance.MapPost("/sale-preview", (SalePreviewRequest request, ClaimsPrincipal user, StudioDatabase db,
            JobAccessService access, StudioStore studio, StudioPosStore pos) => Run(() =>
        {
            if (!RegisterEndpoints.CanOperate(user, db) ||
                request.JobId is Guid job && !access.HasPermission(user, job, "UsePos"))
                return Results.Forbid();
            return Results.Ok(pos.Preview(request.JobId, request.Sale, studio, WorkflowStore.Name(user),
                Has(db, user, OverridePricing) || user.IsInRole(StudioRoleNames.OperationsManager), Has(db, user, ApplyDiscounts)));
        }));
        finance.MapPost("/receipts/{id:guid}/email", (Guid id, ClaimsPrincipal user, StudioDatabase db,
            JobAccessService access, StudioStore studio, StudioPosStore pos, PosReceiptStore receipts) => Run(() =>
        {
            if (!Has(db, user, Crm.CrmPermissions.Send)) return Results.Forbid();
            var sale = pos.Get(id);
            if (sale?.Status != Aegis.Pos.Core.SaleStatus.Completed || StudioPosStore.GetJobId(sale) is not Guid jobId)
                return Results.NotFound();
            if (!access.HasPermission(user, jobId, "ViewPosTransactions") ||
                !access.HasPermission(user, jobId, "ViewFinancials")) return Results.Forbid();
            var job = studio.GetJob(jobId) ?? throw new KeyNotFoundException();
            var receipt = receipts.GetOrCreate(sale, job, sale.CashierUserId ?? "Studio");
            if (job.ClientId is Guid client)
                new Crm.CrmAccess(db, user).Client(client, Crm.CrmPermissions.Send);
            return Results.Ok(new { DeliveryId = receipts.QueueEmail(receipt, job, WorkflowStore.Name(user)) });
        }));
        finance.MapPost("/refund-preview/{id:guid}", (Guid id, RefundStudioSaleLineRequest[] lines, ClaimsPrincipal user,
            StudioDatabase db, JobAccessService access, StudioPosStore pos) => Run(() =>
        {
            if (!RegisterEndpoints.CanOperate(user, db)) return Results.Forbid();
            var sale = pos.Get(id);
            if (sale is null) return Results.NotFound();
            if (StudioPosStore.GetJobId(sale) is Guid job && !access.HasPermission(user, job, "UsePos"))
                return Results.Forbid();
            return Results.Ok(pos.PreviewRefund(id, lines));
        }));
        finance.MapGet("/discount-approvals", (ClaimsPrincipal user, StudioDatabase db, StudioPosStore pos, JobAccessService access) =>
        {
            if (!Has(db, user, ApproveDiscounts)) return Results.Forbid();
            return Results.Ok(pos.PendingDiscountApprovals().Where(a => CanApprove(user, db, pos, access, a.SaleId))
                .Select(a => new { Approval = a, Pricing = pos.GetPricing(a.SaleId), Items = pos.Get(a.SaleId)?.Lines.Select(l => new { l.Id, l.Description, l.Quantity }) }));
        });
        finance.MapGet("/discount-approvals/{id:guid}", (Guid id, ClaimsPrincipal user, StudioDatabase db,
            StudioPosStore pos, JobAccessService access) =>
        {
            var a = pos.GetDiscountApproval(id);
            if (a is null) return Results.NotFound();
            return AccountingStore.Same(a.AppliedBy, WorkflowStore.Name(user)) || CanApprove(user, db, pos, access, id)
                ? Results.Ok(a) : Results.Forbid();
        });
        finance.MapPost("/discount-approvals/{id:guid}/approve", (Guid id, ClaimsPrincipal user, StudioDatabase db,
            StudioPosStore pos, JobAccessService access) => CanApprove(user, db, pos, access, id)
                ? Run(() => Results.Ok(pos.ApproveDiscount(id, WorkflowStore.Name(user), RegisterEndpoints.CanManage(user, db), user.IsInRole(StudioRoleNames.Administrator))))
                : Results.Forbid());
    }

    private static bool CanApprove(ClaimsPrincipal user, StudioDatabase db, StudioPosStore pos, JobAccessService access, Guid id)
    {
        if (!Has(db, user, ApproveDiscounts)) return false;
        var sale = pos.Get(id);
        if (sale is null) return false;
        if (StudioPosStore.GetJobId(sale) is Guid job) return access.HasPermission(user, job, "ViewFinancials");
        return pos.GetPricingWorkspace(id) is not Guid workspace ||
            new WorkspaceAccessService(db).HasPermission(user, workspace, "View");
    }

    private static PricingConfiguration ReplaceRules(PricingConfiguration current, StudioDiscountRule[] rules, bool promotions)
    {
        static bool Promotional(StudioDiscountRule r) => r.Purpose is DiscountPurpose.Promotion or DiscountPurpose.Coupon;
        if (rules.Any(r => Promotional(r) != promotions)) throw new ArgumentException("Choose the matching discount or promotion section.");
        return current with { Rules = current.Rules.Where(r => Promotional(r) != promotions).Concat(rules).ToArray() };
    }

    private static IResult Change(StudioDatabase db, ClaimsPrincipal user, string permission, long revision,
        Func<PricingConfiguration, PricingConfiguration> change) =>
        Has(db, user, permission) ? Run(() => Results.Ok(new PricingConfigurationStore(db).Update(revision, change, WorkflowStore.Name(user))))
            : Results.Forbid();

    internal static IResult Run(Func<IResult> action)
    {
        try { return action(); }
        catch (UnauthorizedAccessException) { return Results.Forbid(); }
        catch (KeyNotFoundException) { return Results.NotFound(); }
        catch (ArgumentException e) { return StudioError.Validation(e.Message); }
        catch (InvalidOperationException e) { return StudioError.Conflict(e.Message,"pricing_precondition"); }
    }
}
