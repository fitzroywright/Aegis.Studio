using Aegis.Pos.Core;
using Aegis.Studio.Web.Bookings;
using Aegis.Studio.Web.Scheduling;
using Aegis.Studio.Web.FrontDesk;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Pos;
using Microsoft.Extensions.Configuration;
using Npgsql;
using Xunit;

namespace Aegis.Studio.Web.Tests;

public sealed class PaymentConsolidationTests
{
    [StudioPostgresFact]
    public async Task ExternalBookingConfirmationsSerializeAndReplayWithoutOverpayment()
    {
        using var fixture = new IntegratedWorkflowTests.WorkflowContext();
        new StudioAccountsStore(fixture.Database).EnsureSchema();
        var bookingId = Guid.NewGuid();
        using var setup = new NpgsqlCommand("""
            with booking as (
                insert into studio_bookings
                (id,job_id,workspace_id,client_name,client_email,session_type,starts_at_utc,ends_at_utc,source,status,created_at_utc)
                values($1,$2,$3,'Client','client@example.test','Portrait',now(),now()+interval '1 hour',0,0,now())
                returning job_id
            )
            insert into studio_financial_events(id,job_id,kind,amount,created_at_utc)
            select gen_random_uuid(),job_id,'Charge',100,now() from booking
            """, fixture.Connection);
        setup.Parameters.AddWithValue(bookingId);
        setup.Parameters.AddWithValue(fixture.Job);
        setup.Parameters.AddWithValue(fixture.Workspace);
        setup.ExecuteNonQuery();
        var bookings = new BookingStore(fixture.Database, new ScheduleStore(fixture.Database, new ConfigurationBuilder().Build()));

        async Task<RecordPaymentConfirmationRequest?> Confirm(string reference)
        {
            var request = new RecordPaymentConfirmationRequest(70, "JMD", reference, "TestGateway", "Test", DateTimeOffset.UtcNow);
            return await Task.Run(() =>
            {
                try
                {
                    bookings.RecordPayment(bookingId, request);
                    return request;
                }
                catch (InvalidOperationException error) when (error.Message.Contains("exceeds the remaining recorded booking balance"))
                {
                    return null;
                }
            });
        }

        var results = await Task.WhenAll(Confirm("external-first"), Confirm("external-second"));
        var recorded = Assert.Single(results, request => request is not null);
        bookings.RecordPayment(bookingId, recorded!, out var posted);
        Assert.False(posted);
        Assert.Equal(70m, Assert.Single(bookings.GetPayments(bookingId)).Amount);
        Assert.Equal(30m, Aegis.Studio.Web.Finance.FinanceReleaseStore.Balance(fixture.Connection, null, fixture.Job));
    }

    [StudioPostgresFact]
    public async Task SplitDepositPostsAtomicallyAndReplaysTheReceiptWithoutChangingRegisterCash()
    {
        await using var fixture = await FrontDeskBookingRequestTests.DatabaseFixture.Create();
        var store = new FrontDeskBookingRequestStore(fixture.Database);
        var booking = store.Create(new(fixture.Workspace, "Morgan", "customer@example.test", "Portrait booking",
            DateOnly.FromDateTime(DateTime.UtcNow.AddDays(1)), 100, "JMD", null,
            PriceSnapshot:new("portrait","Portrait",1,20000,10000,"JMD",new Dictionary<string,int>())), "cashier");
        var register = fixture.Accounting.OpenRegister("StudioWeb", "cashier", 25);
        var batch = new BookingPaymentBatch([
            new(40,"JMD","Cash","cash-operation",CashReceived:50),
            new(30,"JMD","Card","terminal-transaction"),
            new(30,"JMD","BankTransfer","bank-transaction")
        ], register.TerminalId, register.Id, Guid.NewGuid());

        var invalid = batch with { Payments = [batch.Payments[0], batch.Payments[1] with { Reference = "" }] };
        Assert.Throws<ArgumentException>(() => store.RecordPayments(booking.Id, invalid, "cashier"));
        Assert.DoesNotContain(fixture.Accounting.History(register.Id, "cashier", false), entry => entry.Kind == "Deposit");

        var receipts = await Task.WhenAll(Task.Run(() => store.RecordPayments(booking.Id, batch, "cashier")),
            Task.Run(() => store.RecordPayments(booking.Id, batch, "cashier")));
        Assert.All(receipts, result => Assert.Equal(100, result.RecordedDeposit));
        var receipt = store.GetReceipt(booking.Id, batch.OperationId!.Value);
        Assert.Equal(100, receipt.Paid);
        Assert.Equal(100, receipt.Balance);
        Assert.Equal(0, receipt.Settlement?.Paid);
        Assert.Equal(register.TerminalId, receipt.Register);
        Assert.Equal(3, receipt.Tenders.Count);
        Assert.Equal(65, fixture.Accounting.SubmitCount(register.Id, new(65, null), "cashier").ExpectedCash);
        var changed = batch with { Payments = batch.Payments.Select(p => p with { Reference = p.Reference + "-changed" }).ToArray() };
        Assert.Throws<ArgumentException>(() => store.RecordPayments(booking.Id, changed, "cashier"));
    }

    [StudioPostgresFact]
    public async Task RegisterAssignedToOneLocationCannotPostForAnother()
    {
        await using var fixture = await FrontDeskBookingRequestTests.DatabaseFixture.Create();
        fixture.Accounting.SaveTerminal(new RegisterConfiguration("Portraits", true, fixture.Workspace));
        var register = fixture.Accounting.OpenRegister("Portraits", "cashier", 0);
        using var connection = fixture.Database.OpenConnection();

        var context = PaymentContext.Read(connection, null, null, "cashier", fixture.Workspace, register.TerminalId);
        Assert.Equal(register.Id, context.Session?.Id);
        var otherWorkspace = Guid.NewGuid();
        Assert.Throws<InvalidOperationException>(() =>
            PaymentContext.Read(connection, null, null, "cashier", otherWorkspace, register.TerminalId));
        Assert.False(PaymentContext.Read(connection, null, null, "cashier", otherWorkspace).CanPost);
    }

    [StudioPostgresFact]
    public async Task CashlessAndUnmanagedPoliciesApplyAtPostingAndConcurrentPaymentsCannotOverdraw()
    {
        using var fixture = new IntegratedWorkflowTests.WorkflowContext();
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string,string?>
        {
            ["Studio:Payments:Registers:Cashless:CashEnabled"]="false",
            [$"Studio:Payments:Locations:{fixture.Workspace:D}:RegisterManagementEnabled"]="false"
        }).Build();
        var pos = new StudioPosStore(fixture.Database, new PosAuditStore(fixture.Database), config);
        var studio = new StudioStore(fixture.Database, new WorkspaceStore(fixture.Database));
        studio.AddFinancialEvent(fixture.Job, new("Charge",100,"Agreed price"));
        var cashless = fixture.OpenRegister("Cashless", "cashier");

        var first = pos.Create(fixture.Job, new([new("BALANCE","Payment",70,1)],Guid.NewGuid(),true), studio,"cashier");
        var second = pos.Create(fixture.Job, new([new("BALANCE","Payment",70,1)],Guid.NewGuid(),true), studio,"second");
        using (var c = fixture.Database.OpenConnection())
        {
            var context = PaymentContext.Read(c,null,config,"cashier",fixture.Workspace,cashless.TerminalId);
            Assert.False(context.ManagementEnabled);
            Assert.DoesNotContain(TenderKind.Cash, context.Methods);
            Assert.True(context.CanPost);
        }
        Assert.Throws<ArgumentException>(() => pos.Complete(first.Id,new([new(TenderKind.Cash,70,null)],"Cashless"),"cashier"));

        async Task<bool> Collect(Guid sale, string actor)
        {
            return await Task.Run(() =>
            {
                try
                {
                    pos.Complete(sale,new([new(TenderKind.BankTransfer,70,actor+"-bank")],null),actor);
                    return true;
                }
                catch (InvalidOperationException error) when (error.Message.Contains("remaining job balance")) { return false; }
            });
        }
        var posted = await Task.WhenAll(Collect(first.Id,"cashier"),Collect(second.Id,"second"));
        Assert.Single(posted, recorded => recorded);
        using var connection = fixture.Database.OpenConnection();
        var summary = JobPaymentSummary.Read(connection,null,fixture.Job);
        Assert.Equal(30,summary.Balance);
        var entry = Assert.Single(fixture.Accounting.PaymentHistory(fixture.Job), x => x.Kind == "Settlement");
        Assert.Null(entry.SessionId);
        Assert.Contains(entry.Actor, new[] { "cashier", "second" });
    }
}
