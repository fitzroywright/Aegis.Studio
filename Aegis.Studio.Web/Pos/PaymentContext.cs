using System.Security.Claims;
using Aegis.Pos.Core;
using Aegis.Studio.Web.Calendars;
using Aegis.Studio.Web.FrontDesk;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Npgsql;

namespace Aegis.Studio.Web.Pos;

public sealed record PaymentContext(bool ManagementEnabled, RegisterSession? Session, bool CanPost,
    IReadOnlyList<TenderKind> Methods)
{
    private static readonly TenderKind[] AvailableMethods =
        [TenderKind.Cash, TenderKind.Card, TenderKind.BankTransfer, TenderKind.Cheque, TenderKind.Other];

    internal static PaymentContext Read(NpgsqlConnection connection, NpgsqlTransaction? transaction,
        IConfiguration? configuration, string actor, Guid? workspace, string? terminal = null)
    {
        var (session, registerWorkspace) = AccountingStore.FindPostingRegister(connection, transaction, terminal, actor, workspace);
        if (terminal is not null && session is null)
            throw new InvalidOperationException("The selected register is closed or unavailable for this payment.");

        var settings = configuration?.GetSection("Studio:Payments");
        var location = workspace ?? registerWorkspace;
        var scopes = new[]
        {
            settings,
            location is Guid target ? settings?.GetSection($"Locations:{target:D}") : null,
            session is not null ? settings?.GetSection($"Registers:{session.TerminalId}") : null
        };
        var management = StudioBusinessDays.EnforcementActive(connection, transaction) || !scopes.Any(scope => scope?.GetValue<bool?>("RegisterManagementEnabled") == false);
        var methods = AvailableMethods.AsEnumerable();
        var organizationMethods = settings?["Methods"] ?? "Cash,Card,BankTransfer";
        methods = methods.Where(method => Includes(organizationMethods, method));
        foreach (var scope in scopes)
        {
            if (scope?["Methods"] is string allowlist)
                methods = methods.Where(method => Includes(allowlist, method));
            if (scope?.GetValue<bool?>("CashEnabled") == false)
                methods = methods.Where(method => method != TenderKind.Cash);
        }
        return new(management, management ? session : null, !management || session is not null, methods.ToArray());
    }

    internal RegisterSession? RequirePosting(NpgsqlConnection connection, NpgsqlTransaction transaction,
        Guid? expectedSession)
    {
        if (expectedSession.HasValue && expectedSession != Session?.Id)
            throw new InvalidOperationException("The register session changed. Reopen the payment and check the active register.");
        if (!ManagementEnabled) return null;
        AccountingStore.RequirePostingDay(connection, transaction);
        var session = Session ?? throw new InvalidOperationException("Open a register assigned to you before posting a payment.");
        StudioBusinessDays.RequirePosting(connection, transaction, session);
        return session;
    }

    internal void ValidateMethod(TenderKind kind)
    {
        if (!Methods.Contains(kind)) throw new ArgumentException("Choose an enabled payment method.");
    }

    internal static void ValidatePayment(TenderKind kind, decimal amount, string? reference, decimal? cashReceived)
    {
        AccountingStore.ValidateAmount(amount);
        if (amount == 0) throw new ArgumentException("Enter a positive payment amount.");
        if ((reference?.Length ?? 0) > 200) throw new ArgumentException("Use a payment reference of at most 200 characters.");
        if (kind != TenderKind.Cash && string.IsNullOrWhiteSpace(reference))
            throw new ArgumentException("Enter a payment reference.");
        if (cashReceived is decimal received)
        {
            AccountingStore.ValidateAmount(received);
            if (kind != TenderKind.Cash || received < amount)
                throw new ArgumentException("The amount tendered is less than the payment amount.");
        }
    }

    private static bool Includes(string allowlist, TenderKind method) =>
        allowlist.Split(',', StringSplitOptions.TrimEntries).Contains(method.ToString(), StringComparer.OrdinalIgnoreCase);

    internal static void MapPaymentContext(WebApplication app)
    {
        app.MapGet("/api/pos/payment-context", (Guid? jobId, Guid? bookingId, ClaimsPrincipal user,
            StudioDatabase db, StudioStore studio, JobAccessService access, IConfiguration configuration) =>
            RegisterEndpoints.Run(() =>
            {
                if (!RegisterEndpoints.CanOperate(user, db)) return Results.Forbid();
                Guid? workspace = null;
                if (bookingId is Guid booking)
                {
                    var request = new FrontDeskBookingRequestStore(db).Get(booking) ?? throw new KeyNotFoundException();
                    if (!FrontDeskBookingRequestEndpoints.CanAccessBooking(user, db, request)) return Results.Forbid();
                    workspace = request.Request.WorkspaceId;
                }
                else if (jobId is Guid job)
                {
                    if (!access.HasPermission(user, job, "UsePos")) return Results.Forbid();
                    workspace = (studio.GetJob(job) ?? throw new KeyNotFoundException()).WorkspaceId;
                }
                using var connection = db.OpenConnection();
                return Results.Ok(Read(connection, null, configuration, Workflow.WorkflowStore.Name(user), workspace));
            })).RequireAuthorization();

        app.MapGet("/api/jobs/{id:guid}/payment-summary", (Guid id, ClaimsPrincipal user, StudioDatabase db,
            JobAccessService access) => RegisterEndpoints.Run(() =>
            {
                if (!access.HasPermission(user, id, "ViewFinancials") && !access.HasPermission(user, id, "UsePos"))
                    return Results.Forbid();
                using var connection = db.OpenConnection();
                return Results.Ok(JobPaymentSummary.Read(connection, null, id));
            })).RequireAuthorization();
    }
}
