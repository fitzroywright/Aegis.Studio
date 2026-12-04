using System.Text.Json;
using Aegis.Pos.Core;
using Aegis.Studio.Domain.Pricing;
using Aegis.Studio.Web.Finance;
using Aegis.Studio.Web.Production;
using Npgsql;
using static Aegis.Studio.Web.Production.CommercialTemplateStore;

namespace Aegis.Studio.Web.Pos;

public sealed partial class StudioPosStore
{
    private const string RefundColumns = """
        id,source_id,source_kind,requested_by,status,payload::text,requested_at_utc,decided_by,decision_note,
        decided_at_utc,executed_by,executed_at_utc
        """;

    public RegisterRefund RequestRefund(Guid saleId, RefundStudioSaleRequest request, string actor)
    {
        using var saleLock = new PosOperationLock(database, $"POS:{saleId:D}");
        var persisted = GetSnapshot(saleId) ?? throw new KeyNotFoundException("Sale was not found.");
        if (persisted.ReferenceType == MockGalleryReferenceType)
            throw new InvalidOperationException("Demo gallery sales cannot enter the register refund workflow.");
        var sale = Rehydrate(persisted);
        request = request with { Reason = AccountingStore.RequiredText(request.Reason, "Refund reason", 500) };
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        AccountingStore.LockRegister(c, tx);
        var result = SaveRefundRequest(c, tx, saleId, "Sale", actor, request,
            id => sale.RecordRefund(BuildRefund(sale, persisted.Pricing, id, request, out _)));
        tx.Commit();
        return result;
    }

    public RegisterRefund RequestPaymentRefund(Guid jobId, Guid paymentId, PaymentRefundRequest request, string actor)
    {
        AccountingStore.ValidateAmount(request.Amount);
        if (request.Amount == 0) throw new ArgumentException("Enter a positive refund amount.");
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        AccountingStore.LockRegister(c, tx);
        var payment = ReadRefundablePayment(c, tx, paymentId);
        if (payment.JobId != jobId) throw new KeyNotFoundException("Payment was not found for this job.");
        var payload = new RefundStudioSaleRequest([], [new(payment.Tender!.Value, request.Amount, payment.Reference)],
            AccountingStore.RequiredText(request.Reason, "Refund reason", 500), request.OperationId);
        var result = SaveRefundRequest(c, tx, paymentId, "Payment", actor, payload,
            _ => RequireRefundableAmount(c, tx, payment, request.Amount));
        tx.Commit();
        return result;
    }

    private static RegisterRefund SaveRefundRequest(NpgsqlConnection c, NpgsqlTransaction tx, Guid sourceId,
        string sourceKind, string actor, RefundStudioSaleRequest request, Action<Guid> validate)
    {
        if (request.OperationId is not Guid requestId || requestId == Guid.Empty)
            throw new ArgumentException("A refund request ID is required.");
        var payload = JsonSerializer.Serialize(request);
        var prior = ReadRefund(c, tx, requestId);
        if (prior is not null)
        {
            if (prior.SourceId != sourceId || prior.SourceKind != sourceKind || !AccountingStore.Same(prior.RequestedBy, actor) ||
                JsonSerializer.Serialize(prior.Request) != payload)
                throw new InvalidOperationException("This refund request identifier has already been used.");
            return prior;
        }
        AccountingStore.RequirePostingDay(c, tx);
        validate(requestId);
        using var pending = Command(c, tx, """
            select exists(select 1 from studio_register_refund_requests
                          where source_id=$1 and source_kind=$2 and status in ('Pending','Approved'))
            """, sourceId, sourceKind);
        if ((bool)pending.ExecuteScalar()!) throw new InvalidOperationException("Resolve the existing refund request for this transaction.");
        Execute(c, tx, """
            insert into studio_register_refund_requests(id,source_id,source_kind,requested_by,status,payload)
            values($1,$2,$3,$4,'Pending',$5::jsonb)
            """, requestId, sourceId, sourceKind, actor, payload);
        return ReadRefund(c, tx, requestId)!;
    }

    public IReadOnlyList<RegisterRefund> ListRefunds(string actor, bool manager)
    {
        using var c = database.OpenConnection();
        using var q = Command(c, null, $"""
            select {RefundColumns} from studio_register_refund_requests
            where $1 or lower(requested_by)=lower($2)
            order by (status in ('Pending','Approved')) desc,requested_at_utc desc
            """, manager, actor);
        using var r = q.ExecuteReader();
        List<RegisterRefund> result = [];
        while (r.Read()) result.Add(ReadRefund(r));
        return result;
    }

    public RegisterRefund DecideRefund(Guid id, string actor, bool approve, string note, bool administrator = false)
    {
        note = AccountingStore.RequiredText(note, "Decision note", 500);
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        AccountingStore.LockRegister(c, tx);
        var request = ReadRefund(c, tx, id) ?? throw new KeyNotFoundException("Refund request was not found.");
        if (!administrator && AccountingStore.Same(request.RequestedBy, actor)) throw new UnauthorizedAccessException("A separate manager must review this request.");
        if (request.Status != "Pending" && (approve || request.Status != "Approved"))
            throw new InvalidOperationException("This refund has already been resolved.");
        Execute(c, tx, """
            insert into studio_register_refund_decisions(id,request_id,status,actor,note)
            values($1,$2,$3,$4,$5)
            """, Guid.NewGuid(), id, approve ? "Approved" : "Rejected", actor, note);
        Execute(c, tx, """
            update studio_register_refund_requests set status=$2,decided_by=$3,decision_note=$4,
                decided_at_utc=clock_timestamp() where id=$1
            """, id, approve ? "Approved" : "Rejected", actor, note);
        var result = ReadRefund(c, tx, id)!;
        tx.Commit();
        return result;
    }

    public RegisterRefund ExecuteRefund(Guid id, string actor, bool manager, string? reference = null)
    {
        using var c = database.OpenConnection();
        var initial = ReadRefund(c, null, id) ?? throw new KeyNotFoundException("Refund request was not found.");
        using var saleLock = initial.SourceKind == "Sale" ? new PosOperationLock(database, $"POS:{initial.SourceId:D}") : null;
        using var tx = c.BeginTransaction();
        AccountingStore.LockRegister(c, tx);
        var request = ReadRefund(c, tx, id)!;
        if (!manager && !AccountingStore.Same(request.RequestedBy, actor)) throw new UnauthorizedAccessException();
        if (request.Status == "Executed") return request;
        if (request.Status != "Approved") throw new InvalidOperationException("The refund requires independent managerial approval.");
        if (request.Request.Tenders.Any(t => t.Kind != TenderKind.Cash))
            reference = AccountingStore.RequiredText(reference, "Refund confirmation reference", 200);
        var payment = request.SourceKind == "Payment" ? ReadRefundablePayment(c, tx, request.SourceId) : null;
        var sale = request.SourceKind == "Sale" ? GetSnapshot(request.SourceId) : null;
        Guid? job = payment?.JobId ?? (sale is null ? null : GetJobId(Rehydrate(sale)));
        var workspace = sale?.PricingWorkspace;
        if (job is Guid idOfJob)
        {
            using var location = Command(c, tx, "select workspace_id from studio_jobs where id=$1", idOfJob);
            workspace = location.ExecuteScalar() as Guid?;
        }
        var context = PaymentContext.Read(c, tx, configuration, actor, workspace);
        var register = context.RequirePosting(c, tx, null);
        var cash = request.Request.Tenders.Where(t => t.Kind == TenderKind.Cash).Sum(t => t.Amount);
        if (register is not null) AccountingStore.RequireCashAvailable(c, tx, register, cash);
        if (request.SourceKind == "Sale") PostSaleRefund(c, tx, request, register, actor, reference);
        else PostPaymentRefund(c, tx, request, register, actor, reference);
        Execute(c, tx, """
            update studio_register_refund_requests set status='Executed',executed_by=$2,executed_at_utc=clock_timestamp()
            where id=$1
            """, id, actor);
        var result = ReadRefund(c, tx, id)!;
        tx.Commit();
        return result;
    }

    private void PostSaleRefund(NpgsqlConnection c, NpgsqlTransaction tx, RegisterRefund request, RegisterSession? register, string actor, string? reference)
    {
        var persisted = GetSnapshot(request.SourceId) ?? throw new KeyNotFoundException("Sale was not found.");
        var sale = Rehydrate(persisted);
        var refund = BuildRefund(sale, persisted.Pricing, request.Id, request.Request, out var reversals);
        sale.RecordRefund(refund);
        var jobId = GetJobId(sale);
        Save(sale, persisted.FinancialEventPosted, persisted.ClientRequestId, existingConnection: c, existingTransaction: tx);
        foreach (var (lineId, components) in reversals)
            Execute(c, tx, """
                update studio_pos_refund_lines set pricing_reversal=$3::jsonb where refund_id=$1 and sale_line_id=$2
                """, refund.Id, lineId, JsonSerializer.Serialize(components, PricingConfigurationStore.Json));
        foreach (var tender in refund.Tenders)
            AccountingStore.PostEntry(c, tx, tender.Id, register?.Id, refund.Id, jobId,
                persisted.AppliesToBalance ? "SettlementRefund" : "SaleRefund",
                tender.Kind, -tender.Amount, actor, refund.Reason, reference ?? tender.Reference);
        if (jobId is Guid job)
        {
            WriteJobFinancialEvent(c, tx, refund.Id, job, persisted.AppliesToBalance ? "Refund" : "POS Refund",
                -refund.Total, refund.Reason, refund.Tenders, actor);
            ProductionOrderLinker.Sync(c, tx, sale.Id, actor);
        }
        PosAuditStore.Record(c, tx, "RefundCompleted", request.SourceId, jobId, actor, -refund.Total, refund.Reason);
    }

    private static void PostPaymentRefund(NpgsqlConnection c, NpgsqlTransaction tx, RegisterRefund request, RegisterSession? register, string actor, string? reference)
    {
        var payment = ReadRefundablePayment(c, tx, request.SourceId);
        var tender = request.Request.Tenders.Single();
        RequireRefundableAmount(c, tx, payment, tender.Amount);
        var job = payment.JobId!.Value;
        AccountingStore.PostEntry(c, tx, request.Id, register?.Id, request.Id, job,
            payment.Kind == "Deposit" ? "DepositReversal" : "SettlementRefund",
            tender.Kind, -tender.Amount, actor, request.Request.Reason, reference ?? payment.Reference);
        WriteJobFinancialEvent(c, tx, request.Id, job, "Refund", -tender.Amount, request.Request.Reason,
            [Tender.Create(tender.Kind, tender.Amount, tender.Reference)], actor);
    }

    private static RegisterEntry ReadRefundablePayment(NpgsqlConnection c, NpgsqlTransaction tx, Guid id) =>
        AccountingStore.ReadEntries(c, tx, """
            id=$1 and job_id is not null and tender is not null
            and kind in ('Deposit','Settlement') and amount>0
            and exists(select 1 from studio_frontdesk_deposits d where d.id=studio_register_entries.source_id
                and (studio_register_entries.session_id is not null or d.operation_id is not null))
            """, id).SingleOrDefault() ?? throw new KeyNotFoundException("Refundable payment was not found.");

    private static void RequireRefundableAmount(NpgsqlConnection c, NpgsqlTransaction tx, RegisterEntry payment, decimal amount)
    {
        using var q = Command(c, tx, """
            select coalesce(sum(-e.amount),0) from studio_register_entries e
            join studio_register_refund_requests r on r.id=e.source_id
            where r.source_kind='Payment' and r.source_id=$1 and r.status='Executed'
            """, payment.Id);
        if (amount > payment.Amount - (decimal)q.ExecuteScalar()!)
            throw new InvalidOperationException("This amount exceeds the remaining refundable payment.");
    }

    private static Refund BuildRefund(Sale sale, PriceSnapshot? pricing, Guid id, RefundStudioSaleRequest request,
        out Dictionary<Guid, IReadOnlyList<ComponentPrice>> reversals)
    {
        if (request.Lines is not { Count: > 0 } || request.Tenders is not { Count: > 0 })
            throw new ArgumentException("Choose at least one refund line and payment method.");
        if (request.Tenders.Any(x => !Enum.IsDefined(x.Kind)))
            throw new ArgumentException("Choose a valid refund payment method.");
        var lines = CalculateRefundLines(sale, pricing, request.Lines, out reversals);
        var tenders = request.Tenders.Select(x =>
        {
            AccountingStore.ValidateAmount(x.Amount);
            return Tender.Create(x.Kind, x.Amount, x.Reference);
        }).ToArray();
        return new Refund(id, sale.Id, lines, tenders, request.Reason, DateTimeOffset.UtcNow);
    }

    public RefundPreview PreviewRefund(Guid saleId, IReadOnlyList<RefundStudioSaleLineRequest> requested)
    {
        var persisted = GetSnapshot(saleId) ?? throw new KeyNotFoundException("Sale was not found.");
        var sale = Rehydrate(persisted);
        if(sale.Status != SaleStatus.Completed) throw new InvalidOperationException("Only completed sales can be refunded.");
        var lines = CalculateRefundLines(sale, persisted.Pricing, requested, out var reversals);
        var total = lines.Sum(l => l.Total);
        var remaining = total;
        var tenders = new List<StudioTenderRequest>();
        foreach (var group in sale.Tenders.GroupBy(t => t.Kind).OrderBy(g => g.Key))
        {
            var alreadyRefunded = sale.Refunds.SelectMany(r => r.Tenders).Where(t => t.Kind == group.Key).Sum(t => t.Amount);
            var amount = Math.Min(remaining, group.Sum(t => t.Amount) - alreadyRefunded);
            if (amount <= 0) continue;
            tenders.Add(new(group.Key, amount, null));
            remaining -= amount;
        }
        if (remaining != 0) throw new InvalidOperationException("Refund exceeds the amount originally paid.");
        return new(lines, tenders, total, reversals.Values.SelectMany(r => r).Sum(r => r.TaxAmount),
            reversals.Values.SelectMany(r => r).Sum(r => r.Discount));
    }

    private static List<RefundLine> CalculateRefundLines(Sale sale, PriceSnapshot? pricing, IReadOnlyList<RefundStudioSaleLineRequest> requestedLines,
        out Dictionary<Guid, IReadOnlyList<ComponentPrice>> reversals)
    {
        if (requestedLines.Select(x => x.SaleLineId).Distinct().Count() != requestedLines.Count)
            throw new ArgumentException("Submit only one refund quantity per sale line.");
        reversals = new();
        var lines = new List<RefundLine>();
        foreach (var requested in requestedLines)
        {
            var original = sale.Lines.SingleOrDefault(line => line.Id == requested.SaleLineId)
                ?? throw new ArgumentException("A refunded line does not exist on the original sale.");
            var previous = sale.Refunds.SelectMany(refund => refund.Lines)
                .Where(x => x.SaleLineId == original.Id).Sum(x => x.Quantity);
            if (requested.Quantity <= 0 || requested.Quantity > original.Quantity - previous)
                throw new ArgumentException("Refund quantity exceeds the remaining refundable quantity.");
            var line = new RefundLine(original.Id, original.UnitPrice, requested.Quantity);
            if (pricing?.Lines.SingleOrDefault(x => x.LineId == original.Id) is { } priced)
            {
                var reversal = PricingEngine.Reverse(priced, previous, requested.Quantity, pricing.Precision);
                reversals.Add(original.Id, reversal);
                line = line with { RecordedTotal = reversal.Sum(x => x.Total) };
            }
            lines.Add(line);
        }
        return lines;
    }

    private static RegisterRefund? ReadRefund(NpgsqlConnection c, NpgsqlTransaction? tx, Guid id)
    {
        using var q = Command(c, tx, $"select {RefundColumns} from studio_register_refund_requests where id=$1", id);
        using var r = q.ExecuteReader();
        return r.Read() ? ReadRefund(r) : null;
    }

    private static RegisterRefund ReadRefund(NpgsqlDataReader r) => new(r.GetGuid(0), r.GetGuid(1), r.GetString(2), r.GetString(3), r.GetString(4),
        JsonSerializer.Deserialize<RefundStudioSaleRequest>(r.GetString(5))!, r.GetFieldValue<DateTimeOffset>(6),
        r.IsDBNull(7) ? null : r.GetString(7), r.IsDBNull(8) ? null : r.GetString(8),
        r.IsDBNull(9) ? null : r.GetFieldValue<DateTimeOffset>(9), r.IsDBNull(10) ? null : r.GetString(10),
        r.IsDBNull(11) ? null : r.GetFieldValue<DateTimeOffset>(11));

    private static void WriteJobFinancialEvent(NpgsqlConnection c, NpgsqlTransaction tx, Guid id, Guid job,
        string kind, decimal amount, string note, IEnumerable<Tender> tenders, string actor) =>
        Execute(c, tx, """
            insert into studio_financial_events(id,job_id,kind,amount,note,payment_method,recorded_by,created_at_utc)
            values($1,$2,$3,$4,$5,$6,$7,clock_timestamp())
            """, id, job, kind, amount, note, string.Join(" + ", tenders.Select(t => t.Kind).Distinct()), actor);
}

public sealed record RefundPreview(IReadOnlyList<RefundLine> Lines, IReadOnlyList<StudioTenderRequest> Tenders, decimal Total, decimal Tax, decimal Discount);
