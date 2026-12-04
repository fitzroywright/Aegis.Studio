using Aegis.Pos.Core;
using Aegis.Studio.Web.FrontDesk;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Pos;
using Npgsql;
using Xunit;

namespace Aegis.Studio.Web.Tests;

public sealed class RegisterManagementTests
{
    [StudioPostgresFact]
    public async Task BlindCountSerializesConcurrentCashPostingAndClosedSnapshotIsImmutable()
    {
        using var context = new IntegratedWorkflowTests.WorkflowContext();
        var accounting = context.Accounting;
        var session = context.OpenRegister("Counter", "cashier", 100m);
        var movement = new CashMovementRequest(Guid.NewGuid(), "CashIn", 25m, "Drawer replenishment", "safe-1");
        Assert.Throws<InvalidOperationException>(() => accounting.Reconcile(session.Id));
        Assert.Throws<UnauthorizedAccessException>(() => accounting.MoveCash(session.Id, movement, "another-cashier"));
        Assert.Throws<InvalidOperationException>(() => accounting.OpenRegister("Counter", "another-cashier", 0));
        Assert.Throws<InvalidOperationException>(() => accounting.SignDay(AccountingStore.BusinessDate(DateTimeOffset.UtcNow), "manager", "Reviewed"));

        var post = Task.Run(() =>
        {
            try { accounting.MoveCash(session.Id, movement, "cashier"); return true; }
            catch (InvalidOperationException) { return false; }
        });
        var count = Task.Run(() => accounting.SubmitCount(session.Id, new(99m, "Short"), "cashier"));
        var snapshot = await count;
        Assert.Equal(await post ? 125m : 100m, snapshot.ExpectedCash);
        Assert.Throws<InvalidOperationException>(() => accounting.CloseRegister(session.Id, "cashier", false));
        Assert.Throws<InvalidOperationException>(() => accounting.ApproveVariance(session.Id, "CASHIER", "Self approval"));
        Assert.Throws<InvalidOperationException>(() => accounting.MoveCash(session.Id, movement with { OperationId = Guid.NewGuid() }, "cashier"));
        accounting.ApproveVariance(session.Id, "manager", "Checked with cashier");
        var closed = accounting.CloseRegister(session.Id, "cashier", false);
        Assert.Equal("Closed", closed.Session.Status);
        Assert.Equal(snapshot.CashVariance, accounting.Reconcile(session.Id).CashVariance);
        Assert.Throws<InvalidOperationException>(() => accounting.SubmitCount(session.Id, new(100m, null), "cashier"));
        var history = accounting.History(session.Id, "cashier", false);
        Assert.Contains(history, x => x.Kind == "CashCount");
        Assert.Contains(history, x => x.Kind == "VarianceApproved" && x.Actor == "manager");
        Assert.Contains(history, x => x.Kind == "RegisterClosed");
        var date = AccountingStore.BusinessDate(DateTimeOffset.UtcNow);
        Assert.Equal("manager", accounting.SignDay(date, "manager", "Reviewed").SignedBy);
        Assert.Throws<InvalidOperationException>(() => accounting.OpenRegister("Counter", "cashier", 0));
    }

    [StudioPostgresFact]
    public void AdministratorCanApproveAndCloseTheirRegisterWithAnAuditRecord()
    {
        using var context = new IntegratedWorkflowTests.WorkflowContext();
        var accounting = context.Accounting;
        const string actor = "studio.admin";
        var session = context.OpenRegister("Counter", actor, 100m);
        accounting.SubmitCount(session.Id, new(96m, "Cash counted"), actor);

        Assert.Throws<ArgumentException>(() => accounting.ApproveVariance(session.Id, actor, "", administrator: true));
        Assert.Throws<InvalidOperationException>(() => accounting.ApproveVariance(session.Id, actor, "Manager approval"));
        accounting.ApproveVariance(session.Id, actor, "Reviewed cash shortage", administrator: true);

        Assert.Equal("Closed", accounting.CloseRegister(session.Id, actor, true).Session.Status);
        Assert.Equal(-4m, accounting.Reconcile(session.Id).CashVariance);
        Assert.Contains(accounting.History(session.Id, actor, true),
            entry => entry.Kind == "VarianceApproved" && entry.Actor == actor);
    }

    [StudioPostgresFact]
    public void HandoverRequiresNamedAcceptanceAndIndependentVarianceApproval()
    {
        using var context = new IntegratedWorkflowTests.WorkflowContext();
        var accounting = context.Accounting;
        var session = context.OpenRegister("Counter", "outgoing", 100m);
        var cashIn = new CashMovementRequest(Guid.NewGuid(), "CashIn", 30m, "Drawer replenishment", "safe-2");
        accounting.MoveCash(session.Id, cashIn, "outgoing");
        accounting.MoveCash(session.Id, cashIn, "OUTGOING");
        Assert.Throws<InvalidOperationException>(() => accounting.MoveCash(session.Id, cashIn with { Amount = 31m }, "outgoing"));
        accounting.BeginHandover(session.Id, new("incoming", 128m, "Counted at shift end"), "outgoing");
        Assert.Throws<InvalidOperationException>(() => accounting.MoveCash(session.Id, cashIn with { OperationId = Guid.NewGuid() }, "outgoing"));
        Assert.Throws<InvalidOperationException>(() => accounting.AcceptHandover(session.Id, "incoming"));
        Assert.Throws<InvalidOperationException>(() => accounting.ApproveHandover(session.Id, "outgoing", "Self approval"));
        accounting.ApproveHandover(session.Id, "manager", "Reviewed missing cash");
        Assert.Throws<InvalidOperationException>(() => accounting.AcceptHandover(session.Id, "another-user"));
        accounting.AcceptHandover(session.Id, "incoming");
        Assert.Equal("incoming", accounting.GetSession(session.Id)!.CashierUserId);
        var cashOut = cashIn with { OperationId = Guid.NewGuid(), Kind = "CashOut", Amount = 10m, Reason = "Safe drop" };
        Assert.Throws<UnauthorizedAccessException>(() => accounting.MoveCash(session.Id, cashOut, "outgoing"));
        accounting.MoveCash(session.Id, cashOut, "incoming");
        var snapshot = accounting.SubmitCount(session.Id, new(118m, null), "incoming");
        Assert.Equal(120m, snapshot.ExpectedCash);
        Assert.Contains(accounting.History(session.Id, "incoming", false), x => x.Kind == "HandoverAccepted" && x.Actor == "incoming");
    }

    [StudioPostgresFact]
    public void RegisterReportsSeparateRevenueAndSettlementAndRefundPostsToExecutingSession()
    {
        using var context = new IntegratedWorkflowTests.WorkflowContext();
        var accounting = context.Accounting;
        var pos = new StudioPosStore(context.Database, new PosAuditStore(context.Database));
        var studio = new StudioStore(context.Database, new WorkspaceStore(context.Database));
        studio.AddFinancialEvent(context.Job, new("Charge", 50m, "Invoice"));
        var sale = pos.Create(context.Job, new([new("RETAIL", "Frame", 40m, 1)], Guid.NewGuid()), studio, "cashier", true);
        var settlement = pos.Create(context.Job, new([new("BALANCE", "Payment", 50m, 1)], Guid.NewGuid(), true), studio, "cashier");
        var tender = new CompleteStudioSaleRequest([new(TenderKind.Cash, 40m, null)], null);
        Assert.Throws<InvalidOperationException>(() => pos.Complete(sale.Id, tender, "cashier"));
        var initial = context.OpenRegister("Counter A", "cashier", 100m);
        Assert.Throws<InvalidOperationException>(() => pos.Complete(sale.Id, tender, "another"));
        pos.Complete(sale.Id, tender, "cashier");
        pos.Complete(sale.Id, tender, "cashier");
        var card = new CompleteStudioSaleRequest([new(TenderKind.Card, 50m, "terminal-slip-1")], null);
        pos.Complete(settlement.Id, card, "cashier");
        var duplicate = pos.Create(context.Job, new([new("RETAIL", "Frame", 50m, 1)], Guid.NewGuid()), studio, "cashier", true);
        Assert.Throws<InvalidOperationException>(() => pos.Complete(duplicate.Id, card, "cashier"));
        Assert.Equal(SaleStatus.Draft, pos.Get(duplicate.Id)!.Status);
        var request = new RefundStudioSaleRequest([new(sale.Lines.Single().Id, 40m, 1)],
            [new(TenderKind.Cash, 40m, null)], "Customer return", Guid.NewGuid());
        var rejected = pos.RequestRefund(sale.Id, request, "cashier");
        Assert.Throws<UnauthorizedAccessException>(() => pos.DecideRefund(rejected.Id, "CASHIER", true, "Self approval"));
        Assert.Throws<InvalidOperationException>(() => pos.ExecuteRefund(rejected.Id, "cashier", false));
        pos.DecideRefund(rejected.Id, "manager", false, "Needs returned item");
        var approved = pos.RequestRefund(sale.Id, request with { OperationId = Guid.NewGuid() }, "cashier");
        pos.DecideRefund(approved.Id, "manager", true, "Item returned");

        accounting.SubmitCount(initial.Id, new(140m, null), "cashier");
        accounting.CloseRegister(initial.Id, "cashier", false);
        var date = AccountingStore.BusinessDate(DateTimeOffset.UtcNow);
        Assert.Throws<InvalidOperationException>(() => accounting.SignDay(date, "manager", "Refund pending"));
        Assert.Throws<InvalidOperationException>(() => pos.ExecuteRefund(approved.Id, "cashier", false));
        var execution = context.OpenRegister("Counter B", "cashier", 100m);
        Assert.Throws<UnauthorizedAccessException>(() => pos.ExecuteRefund(approved.Id, "another", false));
        Assert.Equal("Executed", pos.ExecuteRefund(approved.Id, "cashier", false).Status);
        Assert.Equal("Executed", pos.ExecuteRefund(approved.Id, "cashier", false).Status);
        Assert.Equal(60m, accounting.SubmitCount(execution.Id, new(60m, null), "cashier").ExpectedCash);
        accounting.CloseRegister(execution.Id, "cashier", false);

        var report = accounting.GetReport(date);
        Assert.Equal(40m, report.GrossSales);
        Assert.Equal(40m, report.SalesRefunds);
        Assert.Equal(0m, report.NetSales);
        Assert.Equal(50m, report.Settlements);
        Assert.Equal(50m, Assert.Single(report.PaymentMethods, row => row.Kind == TenderKind.Card).NetAmount);
        new FrontDeskBookingRequestStore(context.Database).EnsureSchema();
        var history = accounting.PaymentHistory(context.Job);
        Assert.Equal(initial.Id, Assert.Single(history, x => x.Kind == "Sale").SessionId);
        Assert.Equal(execution.Id, Assert.Single(history, x => x.Kind == "SaleRefund").SessionId);
        Assert.Equal(140m, accounting.Reconcile(initial.Id).ExpectedCash);
        Assert.Equal("manager", accounting.SignDay(date, "manager", "Reviewed").SignedBy);
    }

    [StudioPostgresFact]
    public async Task BookingCashRequiresRegisterAndElectronicReceiptsAfterClosePostOnNextBusinessDate()
    {
        await using var fixture = await FrontDeskBookingRequestTests.DatabaseFixture.Create();
        var accounting = fixture.Accounting;
        var bookings = new FrontDeskBookingRequestStore(fixture.Database);
        var booking = bookings.Create(new(fixture.Workspace, "Client", "client@example.com", "Portrait",
            DateOnly.FromDateTime(DateTime.UtcNow.AddDays(1)), 80m, "JMD", null), "cashier");
        var cash = new VerifiedDepositRequest(50m, "JMD", "Cash", "counter-receipt");
        Assert.Throws<InvalidOperationException>(() => bookings.RecordDeposit(booking.Id, cash, "cashier"));
        Assert.Throws<ArgumentException>(() => bookings.RecordDeposit(booking.Id, cash, "Website", external:true));
        var session = accounting.OpenRegister("StudioWeb", "cashier", 100m);
        bookings.RecordDeposit(booking.Id, cash, "cashier");
        bookings.RecordDeposit(booking.Id, cash, "cashier");
        var payment = Assert.Single(accounting.History(session.Id, "cashier", false), x => x.Kind == "Deposit");
        Assert.Equal(50m, payment.Amount);
        var pos = new StudioPosStore(fixture.Database, new PosAuditStore(fixture.Database));
        var refund = pos.RequestPaymentRefund(booking.JobId!.Value, payment.Id, new(Guid.NewGuid(), 10m, "Deposit adjustment"), "cashier");
        pos.DecideRefund(refund.Id, "manager", true, "Reviewed");
        pos.ExecuteRefund(refund.Id, "cashier", false);
        Assert.Equal(140m, accounting.SubmitCount(session.Id, new(140m, null), "cashier").ExpectedCash);
        accounting.CloseRegister(session.Id, "cashier", false);
        var date = AccountingStore.BusinessDate(DateTimeOffset.UtcNow);
        accounting.SignDay(date, "manager", "Drawer closed");

        bookings.RecordDeposit(booking.Id, new(30m,"JMD","Card","online-slip"), "Website", external:true);
        Assert.Equal(40m, accounting.GetReport(date).Deposits);
        Assert.Equal(30m, accounting.GetReport(date.AddDays(1)).Deposits);
        Assert.DoesNotContain(accounting.History(session.Id, "cashier", false), x => x.Reference == "online-slip");
    }
}
