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
    private static bool CanManageRegisters(ClaimsPrincipal user,WorkflowStore workflow) =>
        user.IsInRole("Administrator") || workflow.IsOperations(user) || workflow.IsFinance(user);
    private static bool CanReadRegister(RegisterSession session,ClaimsPrincipal user,WorkflowStore workflow) =>
        CanManageRegisters(user,workflow) || (workflow.IsFrontDesk(user) && string.Equals(session.CashierUserId,WorkflowStore.Name(user),StringComparison.OrdinalIgnoreCase));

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

        app.MapGet("/api/pos/catalog", (PosCatalogStore catalog) => Results.Ok(catalog.GetAll()));

        app.MapGet("/api/pos/sales/walk-in", (int? offset, ClaimsPrincipal user, WorkflowStore workflow, StudioPosStore pos) =>
        {
            if (!workflow.IsFrontDesk(user)) return Results.Forbid();
            var sales = pos.GetCompletedWalkInSales(Math.Max(0, offset ?? 0));
            return Results.Ok(new { sales = sales.Take(50), hasMore = sales.Count > 50, canRefund = FrontDeskPosLaunch.CanRefundWalkIn(user, workflow) });
        }).RequireAuthorization();

        RouteGroupBuilder catalogAdmin = app.MapGroup("/api/admin/pos/catalog")
            .RequireAuthorization(new AuthorizeAttribute { Roles = "Administrator" });
        catalogAdmin.MapGet("/", (PosCatalogStore catalog) => Results.Ok(catalog.GetAll(true)));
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

        app.MapPost("/api/pos/sales/{saleId:guid}/refunds/hardened", (Guid saleId, RefundStudioSaleRequest request, ClaimsPrincipal user, StudioStore studio, StudioPosStore pos) =>
        {
            if (pos.Get(saleId) is null)
            {
                return Results.NotFound();
            }
            try
            {
                return Results.Ok(pos.Refund(saleId, request, studio, user.Identity?.Name ?? "Aegis.Studio"));
            }
            catch (Exception exception)
            {
                return Results.BadRequest(new { error = exception.Message });
            }
        });

        RouteGroupBuilder register = app.MapGroup("/api/pos/register").RequireAuthorization();
        register.MapGet("/sessions", (DateOnly? date, ClaimsPrincipal user, WorkflowStore workflow, AccountingStore accounting) =>
        {
            if (!workflow.IsFrontDesk(user) && !workflow.IsFinance(user)) return Results.Forbid();
            var day = date ?? DateOnly.FromDateTime(DateTime.UtcNow.AddHours(-5));
            var manager = CanManageRegisters(user, workflow);
            var actor = WorkflowStore.Name(user);
            return Results.Ok(new { date = day, canManage = manager, actor,
                sessions = accounting.ListRegisters(day).Where(s => manager || string.Equals(s.CashierUserId,actor,StringComparison.OrdinalIgnoreCase)).ToArray(),
                terminalOpen = accounting.GetOpenRegister("StudioWeb") is not null });
        });
        register.MapPost("/open", (OpenRegisterRequest request, ClaimsPrincipal user, WorkflowStore workflow, AccountingStore accounting) =>
        {
            try
            {
                if (!workflow.IsFrontDesk(user) && !workflow.IsFinance(user)) return Results.Forbid();
                if (request.TerminalId != "StudioWeb") return Results.BadRequest(new {error="Choose the configured StudioWeb register."});
                string cashier = WorkflowStore.Name(user);
                return Results.Ok(accounting.OpenRegister(request.TerminalId, cashier, request.OpeningFloat));
            }
            catch (Exception exception)
            {
                return Results.BadRequest(new { error = exception.Message });
            }
        });
        register.MapGet("/open/{terminalId}", (string terminalId, ClaimsPrincipal user, WorkflowStore workflow, AccountingStore accounting) =>
        {
            if (!workflow.IsFrontDesk(user) && !workflow.IsFinance(user)) return Results.Forbid();
            var session = accounting.GetOpenRegister(terminalId);
            if (session is null) return Results.NotFound();
            return CanReadRegister(session,user,workflow) ? Results.Ok(session) : Results.Forbid();
        });
        register.MapGet("/{sessionId:guid}/reconciliation", (Guid sessionId, ClaimsPrincipal user, WorkflowStore workflow, AccountingStore accounting) =>
        {
            var session = accounting.GetSession(sessionId);
            if (session is null) return Results.NotFound();
            if (!CanReadRegister(session,user,workflow)) return Results.Forbid();
            try { return Results.Ok(accounting.Reconcile(sessionId)); }
            catch (KeyNotFoundException) { return Results.NotFound(); }
            catch (Exception exception) { return Results.BadRequest(new { error = exception.Message }); }
        });
        register.MapPost("/{sessionId:guid}/close", (Guid sessionId, CloseRegisterRequest request, ClaimsPrincipal user, WorkflowStore workflow, AccountingStore accounting) =>
        {
            var session = accounting.GetSession(sessionId);
            if (session is null) return Results.NotFound();
            if (!CanReadRegister(session,user,workflow)) return Results.Forbid();
            try
            {
                // Current reconciliation includes POS tenders only; do not silently certify other cash flows.
                var snapshot = accounting.Reconcile(sessionId,request.CountedCash);
                if (snapshot.CashVariance != 0 && !CanManageRegisters(user,workflow)) return Results.BadRequest(new {error="Cash variance requires a manager to review and close the session."});
                if (snapshot.CashVariance != 0 && string.IsNullOrWhiteSpace(request.Note)) return Results.BadRequest(new {error="Record the reason for the cash variance."});
                return Results.Ok(accounting.CloseRegister(sessionId, request.CountedCash, WorkflowStore.Name(user), request.Note));
            }
            catch (KeyNotFoundException) { return Results.NotFound(); }
            catch (Exception exception) { return Results.BadRequest(new { error = exception.Message }); }
        });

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
}
