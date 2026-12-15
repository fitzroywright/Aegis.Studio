using System.Security.Claims;
using Aegis.Studio.Web.Calendars;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Workflow;
using Microsoft.AspNetCore.Authorization;

namespace Aegis.Studio.Web.Pos;

public static class RegisterEndpoints
{
    public static bool CanManage(ClaimsPrincipal user, StudioDatabase db)
    {
        var roles = new GlobalOperationalRoleStore(db);
        return user.IsInRole("Administrator") || roles.HasRole(user, StudioRoleNames.OperationsManager) ||
            roles.HasRole(user, StudioRoleNames.FinanceManager);
    }

    public static bool CanOperate(ClaimsPrincipal user, StudioDatabase db) =>
        CanManage(user, db) || new GlobalOperationalRoleStore(db).HasRole(user, StudioRoleNames.FrontDesk);

    public static void MapRegister(this WebApplication app)
    {
        app.Services.GetRequiredService<AccountingStore>().MigrateRegisterHistory();
        var group = app.MapGroup("/api/pos/register").RequireAuthorization();
        group.MapGet("/sessions", (DateOnly? date, ClaimsPrincipal user, StudioDatabase db, AccountingStore accounting) =>
            Run(() =>
            {
                if (!CanOperate(user, db)) return Results.Forbid();
                var day = date ?? AccountingStore.BusinessDate(DateTimeOffset.UtcNow);
                var manager = CanManage(user, db);
                var actor = WorkflowStore.Name(user);
                var all = accounting.ListRegisters(day);
                return Results.Ok(new
                {
                    date = day, canManage = manager, isAdministrator = user.IsInRole(StudioRoleNames.Administrator), actor,
                    sessions = all.Where(s => accounting.CanReadSession(s, actor, manager)),
                    terminals = accounting.GetTerminals(),
                    activeTerminals = all.Where(s => s.ClosedAtUtc is null).Select(s => s.TerminalId)
                });
            }));
        group.MapGet("/business-status", (Guid? workspaceId, ClaimsPrincipal user, StudioDatabase db, StudioBusinessDays days, AccountingStore accounting) =>
            Operate(user, db, actor =>
            {
                if (workspaceId is Guid workspace && !new WorkspaceAccessService(db).HasPermission(user, workspace, "View"))
                    return Results.Forbid();
                var manager = CanManage(user, db);
                var status = days.GetStatus(includeRegisterDetails: true);
                using var c = db.OpenConnection();
                var session = AccountingStore.FindPostingRegister(c, null, null, actor, workspaceId).Session;
                var overdue = status.SessionId is Guid id ? accounting.GetSession(id) : null;
                if (overdue is not null && !manager && !AccountingStore.Same(overdue.CashierUserId, actor))
                    status = status with { TerminalId = null, SessionId = null };
                return Results.Ok(new
                {
                    businessDay = status, session, canManage = manager,
                    openedBy = session is null ? null : accounting.GetOpeningUser(session.Id),
                    isAdministrator = user.IsInRole(StudioRoleNames.Administrator)
                });
            }));
        group.MapPost("/reports/{date}/no-activity", (DateOnly date, RegisterDecision request, ClaimsPrincipal user,
            StudioDatabase db, AccountingStore accounting) =>
            Manage(user, db, actor => Results.Ok(accounting.SignDay(date, actor, request.Note, noActivity: true))));
        group.MapPost("/reports/reopen-today", (RegisterDecision request, ClaimsPrincipal user, AccountingStore accounting) =>
            Run(() =>
            {
                accounting.ReopenDay(WorkflowStore.Name(user), request.Note, user.IsInRole(StudioRoleNames.Administrator));
                return Results.NoContent();
            }));
        group.MapPost("/open", (OpenRegisterRequest request, ClaimsPrincipal user, StudioDatabase db, AccountingStore accounting) =>
            Operate(user, db, actor =>
            {
                var terminal = accounting.GetTerminals().FirstOrDefault(t => AccountingStore.Same(t.TerminalId, request.TerminalId));
                if (terminal?.WorkspaceId is Guid workspace && !new WorkspaceAccessService(db).HasPermission(user, workspace, "View"))
                    return Results.Forbid();
                return Results.Ok(accounting.OpenRegister(request.TerminalId, actor, request.OpeningFloat,
                    request.OverrideReason, CanManage(user, db)));
            }));
        group.MapGet("/open/{terminalId}", (string terminalId, ClaimsPrincipal user, StudioDatabase db, AccountingStore accounting) =>
            Operate(user, db, actor =>
            {
                var session = accounting.GetOpenRegister(terminalId);
                if (session is null) return Results.NotFound();
                return accounting.CanReadSession(session, actor, CanManage(user, db)) ? Results.Ok(session) : Results.Forbid();
            }));
        group.MapGet("/{id:guid}", (Guid id, ClaimsPrincipal user, StudioDatabase db, AccountingStore accounting) =>
            Operate(user, db, actor =>
            {
                var session = accounting.GetSession(id) ?? throw new KeyNotFoundException();
                if (!accounting.CanReadSession(session, actor, CanManage(user, db))) return Results.Forbid();
                return Results.Ok(new
                {
                    session,
                    handover = accounting.PendingHandover(id),
                    reconciliation = session.Status is "Counted" or "VarianceReview" or "Closed" ? accounting.Reconcile(id) : null
                });
            }));
        group.MapGet("/{id:guid}/reconciliation", (Guid id, ClaimsPrincipal user, StudioDatabase db, AccountingStore accounting) =>
            Operate(user, db, actor =>
            {
                var session = accounting.GetSession(id) ?? throw new KeyNotFoundException();
                if (!accounting.CanReadSession(session, actor, CanManage(user, db))) return Results.Forbid();
                return Results.Ok(accounting.Reconcile(id));
            }));
        group.MapGet("/{id:guid}/transactions", (Guid id, ClaimsPrincipal user, StudioDatabase db, AccountingStore accounting) =>
            Operate(user, db, actor => Results.Ok(accounting.History(id, actor, CanManage(user, db)))));
        group.MapPost("/{id:guid}/cash-movements", (Guid id, CashMovementRequest request, ClaimsPrincipal user, StudioDatabase db, AccountingStore accounting) =>
            Operate(user, db, actor => { accounting.MoveCash(id, request, actor); return Results.NoContent(); }));
        group.MapPost("/{id:guid}/handover", (Guid id, HandoverRequest request, ClaimsPrincipal user, StudioDatabase db, AccountingStore accounting) =>
            Operate(user, db, actor => { accounting.BeginHandover(id, request, actor); return Results.NoContent(); }));
        group.MapPost("/{id:guid}/accept-handover", (Guid id, ClaimsPrincipal user, StudioDatabase db, AccountingStore accounting) =>
            Operate(user, db, actor => { accounting.AcceptHandover(id, actor); return Results.NoContent(); }));
        group.MapPost("/{id:guid}/approve-handover", (Guid id, RegisterDecision request, ClaimsPrincipal user, StudioDatabase db, AccountingStore accounting) =>
            Manage(user, db, actor => { accounting.ApproveHandover(id, actor, request.Note, user.IsInRole(StudioRoleNames.Administrator)); return Results.NoContent(); }));
        group.MapPost("/{id:guid}/cancel-handover", (Guid id, RegisterDecision request, ClaimsPrincipal user, StudioDatabase db, AccountingStore accounting) =>
            Operate(user, db, actor => { accounting.CancelHandover(id, actor, CanManage(user, db), request.Note); return Results.NoContent(); }));
        group.MapPost("/{id:guid}/count", (Guid id, CloseRegisterRequest request, ClaimsPrincipal user, StudioDatabase db, AccountingStore accounting) =>
            Operate(user, db, actor => Results.Ok(accounting.SubmitCount(id, request, actor, CanManage(user, db)))));
        group.MapPost("/{id:guid}/approve-variance", (Guid id, RegisterDecision request, ClaimsPrincipal user, StudioDatabase db, AccountingStore accounting) =>
            Manage(user, db, actor => { accounting.ApproveVariance(id, actor, request.Note, user.IsInRole(StudioRoleNames.Administrator)); return Results.NoContent(); }));
        group.MapPost("/{id:guid}/close", (Guid id, ClaimsPrincipal user, StudioDatabase db, AccountingStore accounting) =>
            Operate(user, db, actor => Results.Ok(accounting.CloseRegister(id, actor, CanManage(user, db)))));
        group.MapGet("/refunds", (ClaimsPrincipal user, StudioDatabase db, StudioPosStore pos) =>
            Operate(user, db, actor => Results.Ok(pos.ListRefunds(actor, CanManage(user, db)))));
        group.MapPost("/refunds/{id:guid}/approve", (Guid id, RegisterDecision request, ClaimsPrincipal user, StudioDatabase db, StudioPosStore pos) =>
            Manage(user, db, actor => Results.Ok(pos.DecideRefund(id, actor, true, request.Note, user.IsInRole(StudioRoleNames.Administrator)))));
        group.MapPost("/refunds/{id:guid}/reject", (Guid id, RegisterDecision request, ClaimsPrincipal user, StudioDatabase db, StudioPosStore pos) =>
            Manage(user, db, actor => Results.Ok(pos.DecideRefund(id, actor, false, request.Note, user.IsInRole(StudioRoleNames.Administrator)))));
        group.MapPost("/refunds/{id:guid}/execute", (Guid id, RefundExecution request, ClaimsPrincipal user, StudioDatabase db, StudioPosStore pos) =>
            Operate(user, db, actor => Results.Ok(pos.ExecuteRefund(id, actor, CanManage(user, db), request.Reference))));
        group.MapPost("/payments/{jobId:guid}/{paymentId:guid}/refunds",
            (Guid jobId, Guid paymentId, PaymentRefundRequest request, ClaimsPrincipal user, StudioDatabase db, JobAccessService access, StudioPosStore pos) =>
                Operate(user, db, actor => access.HasPermission(user, jobId, "UsePos")
                    ? Results.Ok(pos.RequestPaymentRefund(jobId, paymentId, request, actor)) : Results.Forbid()));
        group.MapGet("/reports/{date}", (DateOnly date, ClaimsPrincipal user, StudioDatabase db, AccountingStore accounting) =>
            Manage(user, db, _ => Results.Ok(accounting.GetReport(date))));
        group.MapPost("/reports/{date}/sign-off", (DateOnly date, RegisterDecision request, ClaimsPrincipal user, StudioDatabase db, AccountingStore accounting) =>
            Manage(user, db, actor => Results.Ok(accounting.SignDay(date, actor, request.Note))));
        app.MapGet("/api/jobs/{id:guid}/payment-history", (Guid id, ClaimsPrincipal user, JobAccessService access, StudioDatabase db, AccountingStore accounting) =>
        {
            var usePos = access.HasPermission(user, id, "UsePos");
            return usePos || access.HasPermission(user, id, "ViewFinancials")
                ? Results.Ok(accounting.PaymentHistory(id, usePos && CanOperate(user, db))) : Results.Forbid();
        }).RequireAuthorization();
        var admin = app.MapGroup("/api/admin/register").RequireAuthorization(new AuthorizeAttribute { Roles = "Administrator" });
        admin.MapGet("/terminals", (AccountingStore accounting) => Results.Ok(accounting.GetTerminals()));
        admin.MapPut("/terminals", (RegisterConfiguration settings, AccountingStore accounting) =>
            Run(() => { accounting.SaveTerminal(settings); return Results.NoContent(); }));
    }

    private static IResult Operate(ClaimsPrincipal user, StudioDatabase db, Func<string, IResult> action) =>
        CanOperate(user, db) ? Run(() => action(WorkflowStore.Name(user))) : Results.Forbid();

    private static IResult Manage(ClaimsPrincipal user, StudioDatabase db, Func<string, IResult> action) =>
        CanManage(user, db) ? Run(() => action(WorkflowStore.Name(user))) : Results.Forbid();

    internal static IResult Run(Func<IResult> action)
    {
        try { return action(); }
        catch (UnauthorizedAccessException) { return Results.Forbid(); }
        catch (KeyNotFoundException) { return Results.NotFound(); }
        catch (ArgumentException ex) { return StudioError.Validation(ex.Message); }
        catch (InvalidOperationException ex) { return StudioError.Conflict(ex.Message,"register_or_payment_precondition"); }
    }
}
