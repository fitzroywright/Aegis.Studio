using Aegis.Pos.Core;

namespace Aegis.Studio.Web.Pos;

public sealed record OpenRegisterRequest(
    string TerminalId,
    decimal OpeningFloat, string? OverrideReason = null);

public sealed record CloseRegisterRequest(
    decimal CountedCash,
    string? Note);

public sealed record RegisterSession(
    Guid Id,
    string TerminalId,
    string CashierUserId,
    decimal OpeningFloat,
    DateTimeOffset OpenedAtUtc,
    DateTimeOffset? ClosedAtUtc,
    decimal? CountedCash,
    decimal? ExpectedCash,
    decimal? Variance,
    string Status);

public sealed record TenderReconciliation(
    TenderKind Kind,
    decimal SalesAmount,
    decimal RefundAmount,
    decimal NetAmount);

public sealed record ReconciliationSnapshot(
    Guid RegisterSessionId,
    DateTimeOffset PeriodStartUtc,
    DateTimeOffset PeriodEndUtc,
    decimal OpeningFloat,
    decimal GrossSales,
    decimal RefundTotal,
    decimal NetSales,
    decimal ExpectedCash,
    decimal? CountedCash,
    decimal? CashVariance,
    IReadOnlyList<TenderReconciliation> Tenders)
{
    public decimal Deposits { get; init; }
    public decimal Settlements { get; init; }
    public decimal SettlementRefunds { get; init; }
    public decimal CashIn { get; init; }
    public decimal CashOut { get; init; }
    public bool IsLegacy { get; init; }
    public Finance.RegisterFinancials? Financials { get; init; }
}

public sealed record RegisterCloseResult(
    RegisterSession Session,
    ReconciliationSnapshot Reconciliation);

public sealed record AccountMapping(
    string Key,
    string AccountCode,
    string? Description);

public sealed record AccountingBatchLine(
    Guid Id,
    string AccountCode,
    string Description,
    decimal Debit,
    decimal Credit);

public sealed record AccountingBatch(
    Guid Id,
    string Reference,
    Guid RegisterSessionId,
    DateTimeOffset PeriodStartUtc,
    DateTimeOffset PeriodEndUtc,
    DateTimeOffset CreatedAtUtc,
    string Status,
    decimal DebitTotal,
    decimal CreditTotal,
    IReadOnlyList<AccountingBatchLine> Lines,
    DateTimeOffset? ExportedAtUtc,
    string? ExternalReference);

public sealed record AccountingExportResult(
    bool Success,
    string Status,
    string? ExternalReference,
    string Message);

public sealed record RegisterEntry(
    Guid Id, Guid? SessionId, Guid SourceId, Guid? JobId, string Kind, TenderKind? Tender,
    decimal Amount, string Actor, string? Reason, string? Reference, DateTimeOffset PostedAtUtc)
{
    public Guid? PosSaleId { get; init; }
    public bool CanRequestPaymentRefund { get; init; }
    public Guid? BookingId { get; init; }
    public Guid? BookingReceiptId { get; init; }
    public decimal? AmountTendered { get; init; }
    public decimal? ChangeDue => AmountTendered - Amount;
}

public sealed record CashMovementRequest(Guid OperationId, string Kind, decimal Amount, string Reason, string Reference);
public sealed record RegisterDecision(string Note);
public sealed record HandoverRequest(string IncomingCashier, decimal CountedCash, string? Note);
public sealed record RegisterHandover(string OutgoingCashier, string IncomingCashier, decimal CountedCash, DateTimeOffset RequestedAtUtc, decimal ExpectedCash, string? ApprovedBy);
public sealed record RegisterConfiguration(string TerminalId, bool Enabled, Guid? WorkspaceId = null, bool ClearWorkspace = false);
public sealed record RegisterDailyClose(DateOnly Date, string SignedBy, string Note, DateTimeOffset SignedAtUtc, string State = "Closed");
public sealed record RegisterReport(
    DateOnly Date, decimal GrossSales, decimal SalesRefunds, decimal NetSales, decimal Deposits,
    decimal Settlements, decimal SettlementRefunds, IReadOnlyList<TenderReconciliation> PaymentMethods,
    IReadOnlyList<RegisterSession> CashVariances, RegisterDailyClose? DailyClose, Finance.RegisterFinancials? Financials = null);

public sealed record RegisterRefund(
    Guid Id, Guid SourceId, string SourceKind, string RequestedBy, string Status, RefundStudioSaleRequest Request,
    DateTimeOffset RequestedAtUtc, string? DecidedBy, string? DecisionNote, DateTimeOffset? DecidedAtUtc,
    string? ExecutedBy, DateTimeOffset? ExecutedAtUtc);
public sealed record PaymentRefundRequest(Guid OperationId, decimal Amount, string Reason);
public sealed record RefundExecution(string? Reference);
