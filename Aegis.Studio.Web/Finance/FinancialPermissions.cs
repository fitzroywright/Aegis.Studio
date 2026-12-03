using System.Security.Claims;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;

namespace Aegis.Studio.Web.Finance;

public static class FinancialPermissions
{
    public const string ManageTax = "studio.tax.manage";
    public const string ManageDiscounts = "studio.discounts.manage";
    public const string ManagePromotions = "studio.promotions.manage";
    public const string ApplyDiscounts = "studio.discounts.apply";
    public const string ApproveDiscounts = "studio.discounts.approve";
    public const string OverridePricing = "studio.pricing.override";
    public const string CreateQuotes = "studio.quotations.create";
    public const string EditQuotes = "studio.quotations.edit";
    public const string ReviseQuotes = "studio.quotations.revise";
    public const string SendQuotes = "studio.quotations.send";
    public const string AcceptQuotes = "studio.quotations.accept";
    public const string CancelQuotes = "studio.quotations.cancel";
    public const string ConvertQuotes = "studio.quotations.convert";
    public const string TaxReports = "studio.reports.tax";
    public const string DiscountReports = "studio.reports.discounts";
    public const string QuoteReports = "studio.reports.quotations";
    public const string FinancialReports = "studio.reports.financial";
    public const string ExportReports = "studio.reports.export";

    public static IReadOnlyList<string> All { get; } =
    [
        ManageTax, ManageDiscounts, ManagePromotions, ApplyDiscounts, ApproveDiscounts, OverridePricing, CreateQuotes,
        EditQuotes, ReviseQuotes, SendQuotes, AcceptQuotes, CancelQuotes, ConvertQuotes, TaxReports, DiscountReports,
        QuoteReports, FinancialReports, ExportReports
    ];

    public static bool Has(StudioDatabase db, ClaimsPrincipal user, string permission) =>
        user.IsInRole(StudioRoleNames.Administrator) || new GlobalOperationalRoleStore(db).HasPermission(user, permission);
}
