using System.Text.Json;
using Aegis.Studio.Domain.Pricing;
using Aegis.Studio.Web.Finance;
using Npgsql;
using static Aegis.Studio.Web.Production.CommercialTemplateStore;

namespace Aegis.Studio.Web.Pos;

public sealed record SaleDiscountApproval(Guid SaleId, string AppliedBy, DiscountAuthority Level, string? ApprovedBy, DateTimeOffset? ApprovedAt);

public sealed partial class StudioPosStore
{
    public PriceSnapshot? GetPricing(Guid id)
    {
        using var c = database.OpenConnection();
        using var q = Command(c, null, "select pricing_snapshot::text from studio_pos_sales where id=$1", id);
        return q.ExecuteScalar() is string json ? JsonSerializer.Deserialize<PriceSnapshot>(json, PricingConfigurationStore.Json) : null;
    }

    internal Guid? GetPricingWorkspace(Guid sale)
    {
        using var c = database.OpenConnection();
        using var q = Command(c, null, "select pricing_workspace_id from studio_pos_sales where id=$1", sale);
        return q.ExecuteScalar() as Guid?;
    }

    public SaleDiscountApproval? GetDiscountApproval(Guid sale)
    {
        using var c = database.OpenConnection();
        return ReadApproval(c, null, sale);
    }

    public IReadOnlyList<SaleDiscountApproval> PendingDiscountApprovals()
    {
        using var c = database.OpenConnection();
        using var q = Command(c, null, """
            select a.sale_id,a.applied_by,a.required_level,a.approved_by,a.approved_at
            from studio_discount_approvals a join studio_pos_sales s on s.id=a.sale_id
            where a.approved_by is null and s.status=0 order by s.created_at_utc desc limit 200
            """);
        using var r = q.ExecuteReader();
        var result = new List<SaleDiscountApproval>();
        while (r.Read()) result.Add(ReadApproval(r));
        return result;
    }

    public SaleDiscountApproval ApproveDiscount(Guid sale, string actor, bool manager, bool administrator = false)
    {
        using var operation = new PosOperationLock(database, $"POS:{sale:D}");
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        var approval = ReadApproval(c, tx, sale) ?? throw new KeyNotFoundException("Discount approval request was not found.");
        bool isOwnDiscount = AccountingStore.Same(approval.AppliedBy, actor);
        if (!administrator && (isOwnDiscount || (approval.Level == DiscountAuthority.Manager && !manager)))
            throw new UnauthorizedAccessException("An independent approver with the required authority must approve this discount.");
        if (approval.ApprovedBy is not null) return approval;
        using var check = Command(c, tx, "select status from studio_pos_sales where id=$1 for update", sale);
        if (check.ExecuteScalar() is not 0)
            throw new InvalidOperationException("Only a draft sale can be approved.");
        Execute(c, tx, """
            update studio_discount_approvals set approved_by=$2,approved_at=now(),administrator_override=$3 where sale_id=$1
            """, sale, actor, administrator && isOwnDiscount);
        var result = ReadApproval(c, tx, sale)!;
        tx.Commit();
        return result;
    }

    private static SaleDiscountApproval? ReadApproval(NpgsqlConnection c, NpgsqlTransaction? tx, Guid sale)
    {
        using var q = Command(c, tx, """
            select sale_id,applied_by,required_level,approved_by,approved_at
            from studio_discount_approvals where sale_id=$1
            """, sale);
        using var r = q.ExecuteReader();
        return r.Read() ? ReadApproval(r) : null;
    }

    private static SaleDiscountApproval ReadApproval(NpgsqlDataReader r) =>
        new(r.GetGuid(0), r.GetString(1), (DiscountAuthority)r.GetInt32(2),
            r.IsDBNull(3) ? null : r.GetString(3), r.IsDBNull(4) ? null : r.GetFieldValue<DateTimeOffset>(4));

    private static void RequireDiscountApprovalAndRedeem(NpgsqlConnection c, NpgsqlTransaction tx, Guid sale, PriceSnapshot? pricing)
    {
        if (pricing is null) return;
        var approval = ReadApproval(c, tx, sale);
        if (approval is { ApprovedBy: null })
            throw new InvalidOperationException("An authorized employee must approve this discount before checkout.");
        foreach (var rule in DiscountRedemptions.Validate(c, tx, pricing, DateTimeOffset.UtcNow))
            Execute(c, tx, "insert into studio_discount_redemptions(sale_id,rule_id) values($1,$2)", sale, rule);

        if (approval?.ApprovedBy is string approver)
        {
            pricing = pricing with
            {
                Lines = pricing.Lines.Select(line => line with
                {
                    Discounts = line.Discounts.Select(d => d with
                    {
                        Input = d.Input with { ApprovedBy = approver, ApprovalId = sale }
                    }).ToArray()
                }).ToArray()
            };
            Execute(c, tx, "update studio_pos_sales set pricing_snapshot=$2::jsonb where id=$1", sale,
                JsonSerializer.Serialize(pricing, PricingConfigurationStore.Json));
        }
    }
}
