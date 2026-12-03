using System.Security.Claims;
using Aegis.Pos.Core;
using Aegis.Studio.Web.Configuration;
using Aegis.Studio.Web.Diagnostics;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Workflow;
using Microsoft.AspNetCore.Authorization;

namespace Aegis.Studio.Web.Pos;

public static class PosHardeningEndpoints
{
    public static IServiceCollection AddStudioPosHardening(this IServiceCollection services)
    {
        services.AddSingleton<PosAuditStore>();
        services.AddSingleton<PosCatalogStore>();
        services.AddSingleton<PosReceiptStore>();
        services.AddSingleton<IAccountingGateway>(provider =>
        {
            IConfiguration configuration = provider.GetRequiredService<IConfiguration>();
            IWebHostEnvironment environment = provider.GetRequiredService<IWebHostEnvironment>();
            bool fileExportEnabled = configuration.GetValue<bool?>("Accounting:Export:Enabled") ?? false;
            return fileExportEnabled
                ? new DelimitedFileAccountingGateway(configuration, environment)
                : new NullAccountingGateway();
        });
        services.AddSingleton<AccountingStore>();
        services.AddStudioEngineeringDiagnostics();
        return services;
    }

    public static void MapStudioPosHardening(this WebApplication app)
    {
        app.MapStudioEngineeringDiagnostics();

        app.MapGet("/api/pos/catalog", (PosCatalogStore catalog, Persistence.StudioDatabase db) => Results.Ok(PriceCatalogue(catalog, db)));

        app.MapGet("/api/pos/sales/walk-in", (int? offset, ClaimsPrincipal user, Aegis.Studio.Web.Persistence.StudioDatabase db, StudioPosStore pos) =>
        {
            if (!RegisterEndpoints.CanOperate(user, db)) return Results.Forbid();
            var sales = pos.GetCompletedWalkInSales(Math.Max(0, offset ?? 0));
            return Results.Ok(new { sales = sales.Take(50), hasMore = sales.Count > 50, canRefund = true });
        }).RequireAuthorization();

        RouteGroupBuilder catalogAdmin = app.MapGroup("/api/admin/pos/catalog")
            .RequireAuthorization(new AuthorizeAttribute { Roles = "Administrator" });
        catalogAdmin.MapGet("/", (PosCatalogStore catalog) => Results.Ok(catalog.GetAll(true)));
        catalogAdmin.MapPost("/preview", (PosCatalogItemRequest request, PosCatalogStore catalog, Persistence.StudioDatabase db) =>
            Finance.PricingEndpoints.Run(() =>
            {
                var configuration = new Finance.PricingConfigurationStore(db).Get();
                var items = catalog.GetAll(true).ToDictionary(p => p.Id);
                Guid id = Guid.NewGuid();
                var item = new PosCatalogItem(id, "", request.Name, request.Category ?? "", request.UnitPrice,
                    true, 0, DateTimeOffset.UtcNow, TaxRate: request.TaxRate, Bundle: request.Bundle,
                    TaxCategoryId: request.TaxCategoryId, TaxInclusive: request.TaxInclusive);
                var now = DateTimeOffset.UtcNow;
                var input = Finance.StudioPricing.CatalogueLine(configuration, items, item, id, null, 1,
                    Finance.StudioPricing.BusinessDate(now), null);
                return Results.Ok(Domain.Pricing.PricingEngine.Calculate([input], [], "JMD", 2, now));
            }));
        catalogAdmin.MapPost("/", (PosCatalogItemRequest request, PosCatalogStore catalog) =>
        {
            try
            {
                PosCatalogItem item = catalog.Save(request);
                return Results.Created($"/api/admin/pos/catalog/{item.Id}", item);
            }
            catch (Exception exception)
            {
                return Results.BadRequest(new { error = exception.Message });
            }
        });
        catalogAdmin.MapPut("/{id:guid}", (Guid id, PosCatalogItemRequest request, PosCatalogStore catalog) =>
        {
            if (catalog.Get(id) is null)
            {
                return Results.NotFound();
            }
            try
            {
                return Results.Ok(catalog.Save(request, id));
            }
            catch (Exception exception)
            {
                return Results.BadRequest(new { error = exception.Message });
            }
        });

        app.MapGet("/api/pos/diagnostics", (StudioPosStore pos, PosAuditStore audit) => Results.Ok(new
        {
            sales = pos.GetDiagnostics(),
            recentAudit = audit.GetRecent(25)
        }));

        app.MapGet("/api/pos/audit", (int? count, PosAuditStore audit) =>
            Results.Ok(audit.GetRecent(count ?? 100)))
            .RequireAuthorization(new AuthorizeAttribute { Roles = "Administrator" });

        app.MapGet("/api/pos/sales/{saleId:guid}/receipt", (Guid saleId, StudioPosStore pos, StudioStore studio, PosReceiptStore receipts) =>
        {
            Sale? sale = pos.Get(saleId);
            if (sale is null || sale.Status != SaleStatus.Completed)
            {
                return Results.NotFound();
            }
            Guid? jobId = StudioPosStore.GetJobId(sale);
            StudioJob? job = jobId.HasValue ? studio.GetJob(jobId.Value) : null;
            if (job is null && sale.ReferenceType != StudioPosStore.WalkInReferenceType) return Results.NotFound();
            PosReceiptDocument receipt = receipts.GetOrCreate(sale, job, sale.CashierUserId ?? "Aegis.Studio");
            return Results.Ok(receipt);
        });

        app.MapGet("/api/pos/sales/{saleId:guid}/receipt/text", (Guid saleId, StudioPosStore pos, StudioStore studio, PosReceiptStore receipts) =>
        {
            Sale? sale = pos.Get(saleId);
            if (sale is null || sale.Status != SaleStatus.Completed)
            {
                return Results.NotFound();
            }
            Guid? jobId = StudioPosStore.GetJobId(sale);
            StudioJob? job = jobId.HasValue ? studio.GetJob(jobId.Value) : null;
            if (job is null && sale.ReferenceType != StudioPosStore.WalkInReferenceType) return Results.NotFound();
            PosReceiptDocument receipt = receipts.GetOrCreate(sale, job, sale.CashierUserId ?? "Aegis.Studio");
            return Results.Text(receipts.RenderText(receipt), "text/plain; charset=utf-8");
        });

        app.MapRegister();
        PaymentContext.MapPaymentContext(app);

        RouteGroupBuilder accountingAdmin = app.MapGroup("/api/admin/accounting")
            .RequireAuthorization(new AuthorizeAttribute { Roles = "Administrator" });
        accountingAdmin.MapGet("/mappings", (AccountingStore accounting) => Results.Ok(accounting.GetMappings()));
        accountingAdmin.MapPut("/mappings", (AccountMapping mapping, AccountingStore accounting) =>
        {
            try { return Results.Ok(accounting.SaveMapping(mapping)); }
            catch (Exception exception) { return Results.BadRequest(new { error = exception.Message }); }
        });
        accountingAdmin.MapPost("/batches/register/{sessionId:guid}", (Guid sessionId, AccountingStore accounting) =>
        {
            try { return Results.Ok(accounting.GenerateBatch(sessionId)); }
            catch (KeyNotFoundException) { return Results.NotFound(); }
            catch (Exception exception) { return Results.BadRequest(new { error = exception.Message }); }
        });
        accountingAdmin.MapGet("/batches/{batchId:guid}", (Guid batchId, AccountingStore accounting) =>
            accounting.GetBatch(batchId) is AccountingBatch batch ? Results.Ok(batch) : Results.NotFound());
        accountingAdmin.MapPost("/batches/{batchId:guid}/export", async (Guid batchId, AccountingStore accounting, CancellationToken cancellationToken) =>
        {
            try
            {
                AccountingExportResult result = await accounting.ExportBatchAsync(batchId, cancellationToken);
                return result.Success ? Results.Ok(result) : Results.Conflict(result);
            }
            catch (KeyNotFoundException) { return Results.NotFound(); }
            catch (Exception exception) { return Results.BadRequest(new { error = exception.Message }); }
        });
    }
    private static IReadOnlyList<PosCatalogItem> PriceCatalogue(PosCatalogStore catalog, Persistence.StudioDatabase db)
    {
        var all = catalog.GetAll(true).ToDictionary(x => x.Id);
        var config = new Finance.PricingConfigurationStore(db).Get();
        var now = DateTimeOffset.UtcNow;
        return all.Values.Where(p => p.IsActive).Select(p =>
        {
            try
            {
                var input = Finance.StudioPricing.CatalogueLine(config, all, p, p.Id, null, 1, Finance.StudioPricing.BusinessDate(now), null);
                var pricing = Domain.Pricing.PricingEngine.Calculate([input], [], "JMD", 2, now);
                return p with { CustomerPrice = pricing.Total, PricePreview = pricing };
            }
            catch (InvalidOperationException)
            {
                return p;
            }
        }).ToArray();
    }

}
