namespace Aegis.Pos.Core;

public sealed record RefundLine(Guid SaleLineId, decimal UnitPrice, int Quantity)
{
    public decimal? RecordedTotal { get; init; }
    public decimal Total => RecordedTotal ?? UnitPrice * Quantity;
}
