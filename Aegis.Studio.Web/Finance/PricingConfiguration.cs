using System.Text.Json;
using Aegis.Studio.Domain.Pricing;
using Aegis.Studio.Web.Persistence;
using Npgsql;
using static Aegis.Studio.Web.Production.CommercialTemplateStore;

namespace Aegis.Studio.Web.Finance;

public sealed record StudioTaxRate(Guid Id, Guid CategoryId, string Code, string Name, string? Description,
    decimal Percent, DateOnly StartsOn, DateOnly? EndsOn, bool Active, Guid? WorkspaceId = null);

public sealed record StudioTaxCategory(Guid Id, string Name, TaxTreatment Treatment);

public enum DiscountPurpose { Promotion, Corporate, Staff, Package, Discretionary, Coupon }
public enum DiscountAuthority { Cashier, Supervisor, Manager }

public sealed record StudioDiscountRule(Guid Id, string Name, string? Description, DiscountPurpose Purpose,
    DiscountKind Kind, decimal Value, DateOnly StartsOn, DateOnly? EndsOn, bool Active, string? CouponCode = null,
    Guid[]? Items = null, string[]? Categories = null, Guid[]? Customers = null, Guid[]? Workspaces = null,
    decimal Minimum = 0, decimal? Maximum = null, int? UsageLimit = null, bool Stackable = false,
    int Priority = 0, DiscountAuthority Authority = DiscountAuthority.Cashier);

public sealed record DiscountLimit(decimal Percent, decimal Amount)
{
    public bool Covers(decimal percent, decimal amount) => percent <= Percent && amount <= Amount;
}

public sealed record DiscountLimits(DiscountLimit Cashier, DiscountLimit Supervisor, DiscountLimit Manager,
    bool DiscretionaryReasonRequired = true)
{
    public static DiscountLimits Default { get; } = new(new(0, 0), new(0, 0), new(100, 999999999m));
}

public sealed record TaxSettings(bool Enabled, Guid? DefaultCategoryId, bool InclusivePrices,
    StudioTaxCategory[] Categories, StudioTaxRate[] Rates);

public sealed record PricingConfiguration(long Revision, TaxSettings Tax, StudioDiscountRule[] Rules, DiscountLimits Limits)
{
    public static PricingConfiguration Default => new(0, new(false, null, false, DefaultCategories, []), [], DiscountLimits.Default);

    private static StudioTaxCategory[] DefaultCategories =>
    [
        new(Guid.Parse("052b1423-5a0b-4f54-a650-39bd88f8bd01"), "Standard taxable", TaxTreatment.Taxable),
        new(Guid.Parse("052b1423-5a0b-4f54-a650-39bd88f8bd02"), "Reduced-rate taxable", TaxTreatment.Taxable),
        new(Guid.Parse("052b1423-5a0b-4f54-a650-39bd88f8bd03"), "Zero-rated", TaxTreatment.ZeroRated),
        new(Guid.Parse("052b1423-5a0b-4f54-a650-39bd88f8bd04"), "Exempt", TaxTreatment.Exempt),
        new(Guid.Parse("052b1423-5a0b-4f54-a650-39bd88f8bd05"), "Not subject to tax", TaxTreatment.OutsideScope)
    ];

    public TaxBasis ResolveTax(Pos.PosCatalogItem item, DateOnly date, Guid? workspace)
    {
        if (item.TaxCategoryId is null && (!Tax.Enabled || Tax.DefaultCategoryId is null))
            return item.TaxRate > 0 ? new(TaxTreatment.Taxable, item.TaxRate, item.TaxInclusive ?? false, RateName: "Catalogue tax")
                : new(TaxTreatment.Unrecorded);
        if (!Tax.Enabled)
            return new(TaxTreatment.Unrecorded);
        var category = Tax.Categories.SingleOrDefault(c => c.Id == (item.TaxCategoryId ?? Tax.DefaultCategoryId))
            ?? throw new InvalidOperationException("The product’s tax category is unavailable. Ask a pricing administrator to assign an active tax category before checkout.");
        var inclusive = item.TaxInclusive ?? Tax.InclusivePrices;
        if (category.Treatment != TaxTreatment.Taxable)
            return new(category.Treatment, Inclusive: inclusive, CategoryId: category.Id, CategoryName: category.Name);

        var rate = Tax.Rates.Where(r => r.Active && r.CategoryId == category.Id && (r.WorkspaceId == null || r.WorkspaceId == workspace)
                && r.StartsOn <= date && (r.EndsOn == null || r.EndsOn >= date))
            .OrderByDescending(r => r.WorkspaceId.HasValue).FirstOrDefault()
            ?? throw new InvalidOperationException($"No tax rate for {category.Name} is active on this sale date. Ask a pricing administrator to configure the rate before checkout.");
        return new(category.Treatment, rate.Percent, inclusive, category.Id, category.Name, rate.Id, rate.Name);
    }

    public void Validate()
    {
        if (Tax.Categories.Length > 200 || Tax.Rates.Length > 1000 || Rules.Length > 1000)
            throw new ArgumentException("Tax or discount configuration exceeds the supported size.");
        if (Tax.Categories.Any(c => c.Id == Guid.Empty || string.IsNullOrWhiteSpace(c.Name) || c.Name.Length > 120 ||
                !Enum.IsDefined(c.Treatment) || c.Treatment == TaxTreatment.Unrecorded) ||
            Tax.Categories.Select(c => c.Id).Distinct().Count() != Tax.Categories.Length)
            throw new ArgumentException("Supply unique tax categories with a name and tax treatment.");
        if (Tax.DefaultCategoryId is Guid categoryId && !Tax.Categories.Any(c => c.Id == categoryId))
            throw new ArgumentException("Select a valid default tax category.");
        if (Tax.Rates.Any(r => r.Id == Guid.Empty || string.IsNullOrWhiteSpace(r.Name) || r.Name.Length > 120 ||
                string.IsNullOrWhiteSpace(r.Code) || r.Code.Length > 40 || r.Percent is < 0 or > 100 ||
                r.EndsOn < r.StartsOn || r.StartsOn == default ||
                !Tax.Categories.Any(c => c.Id == r.CategoryId && c.Treatment == TaxTreatment.Taxable)) ||
            Tax.Rates.Select(r => r.Id).Distinct().Count() != Tax.Rates.Length)
            throw new ArgumentException("Supply valid rates and effective dates for taxable categories.");
        foreach (var scope in Tax.Rates.Where(r => r.Active).GroupBy(r => (r.CategoryId, r.WorkspaceId)))
        {
            DateOnly? lastEnd = null;
            foreach (var rate in scope.OrderBy(r => r.StartsOn))
            {
                if (lastEnd >= rate.StartsOn)
                    throw new ArgumentException("Active tax rate dates overlap within a category and location.");
                lastEnd = rate.EndsOn ?? DateOnly.MaxValue;
            }
        }

        if (Rules.Any(r => r.Id == Guid.Empty || string.IsNullOrWhiteSpace(r.Name) || r.Name.Length > 120 ||
            !Enum.IsDefined(r.Purpose) || !Enum.IsDefined(r.Kind) || !Enum.IsDefined(r.Authority) ||
            r.Value <= 0 || (r.Kind == DiscountKind.Percentage && r.Value > 100) || r.Minimum < 0 ||
            r.Maximum <= 0 || r.UsageLimit <= 0 || r.StartsOn == default || r.EndsOn < r.StartsOn ||
            (r.CouponCode?.Length ?? 0) > 60 ||
            (r.Purpose == DiscountPurpose.Coupon && string.IsNullOrWhiteSpace(r.CouponCode)) ||
            (r.Purpose is DiscountPurpose.Corporate or DiscountPurpose.Staff && r.Customers is not { Length: > 0 })))
            throw new ArgumentException("Supply valid discount values, dates, eligibility and coupon codes.");
        if (Rules.Select(r => r.Id).Distinct().Count() != Rules.Length ||
            Rules.Select(r => r.CouponCode?.Trim()).OfType<string>().GroupBy(c => c, StringComparer.OrdinalIgnoreCase).Any(g => g.Count() > 1))
            throw new ArgumentException("Discount rules and coupon codes must be unique.");

        if (new[] { Limits.Cashier, Limits.Supervisor, Limits.Manager }.Any(l => l.Percent is < 0 or > 100 || l.Amount < 0) ||
            !Limits.Supervisor.Covers(Limits.Cashier.Percent, Limits.Cashier.Amount) ||
            !Limits.Manager.Covers(Limits.Supervisor.Percent, Limits.Supervisor.Amount))
            throw new ArgumentException("Supply nonnegative, ascending cashier, supervisor and manager limits.");
    }
}

public sealed class PricingConfigurationStore(StudioDatabase database)
{
    internal static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    public static void Migrate(StudioDatabase database)
    {
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        Execute(c, tx, """
            select pg_advisory_xact_lock(hashtextextended('StudioCommercialSchema',0));
            create table if not exists studio_pricing_configuration (
                singleton boolean primary key check(singleton),
                revision bigint not null,
                configuration jsonb not null,
                updated_by text not null,
                updated_at timestamptz not null default now()
            );
            alter table studio_pos_catalog add column if not exists tax_category_id uuid;
            alter table studio_pos_catalog add column if not exists tax_inclusive boolean;
            alter table studio_pos_catalog add column if not exists discount_eligible boolean not null default true;
            alter table studio_pos_sales add column if not exists pricing_snapshot jsonb;
            alter table studio_pos_sales add column if not exists pricing_workspace_id uuid references studio_workspaces(id);
            alter table studio_pos_sales add column if not exists pricing_register_id uuid;
            alter table studio_pos_sales add column if not exists settlement_summary jsonb;
            alter table studio_pos_sale_lines add column if not exists line_total numeric(18,2) check(line_total >= 0);
            alter table studio_pos_refund_lines add column if not exists line_total numeric(18,2) check(line_total >= 0);
            alter table studio_pos_refund_lines add column if not exists pricing_reversal jsonb;
            alter table studio_pos_receipt_lines add column if not exists source_sale_line_id uuid;
            create index if not exists ix_studio_pos_reporting on studio_pos_sales(completed_at_utc, pricing_workspace_id)
                where status=2 and not applies_to_balance;
            create table if not exists studio_discount_redemptions (
                sale_id uuid not null references studio_pos_sales(id) on delete cascade,
                rule_id uuid not null,
                redeemed_at timestamptz not null default now(),
                primary key(rule_id,sale_id)
            );
            create table if not exists studio_discount_approvals (
                sale_id uuid primary key references studio_pos_sales(id) on delete cascade,
                applied_by text not null,
                required_level integer not null check(required_level in (1,2)),
                approved_by text,
                approved_at timestamptz
            );
            alter table studio_discount_approvals add column if not exists administrator_override boolean not null default false;
            alter table studio_discount_approvals drop constraint if exists studio_discount_approvals_check;
            do $$
            begin
                if not exists (select 1 from pg_constraint
                    where conrelid='studio_discount_approvals'::regclass and conname='studio_discount_approval_actor_check') then
                    alter table studio_discount_approvals add constraint studio_discount_approval_actor_check
                        check(approved_by is null or lower(approved_by) <> lower(applied_by) or administrator_override);
                end if;
            end;
            $$;
            """);
        Execute(c, tx, """
            insert into studio_pricing_configuration(singleton,revision,configuration,updated_by)
            values(true,0,$1::jsonb,'migration') on conflict do nothing
            """, JsonSerializer.Serialize(PricingConfiguration.Default, Json));
        tx.Commit();
    }

    public PricingConfiguration Get()
    {
        using var c = database.OpenConnection();
        return Get(c);
    }

    public static PricingConfiguration Get(NpgsqlConnection c, NpgsqlTransaction? tx = null, bool locked = false)
    {
        using var q = Command(c, tx, "select configuration::text from studio_pricing_configuration where singleton" + (locked ? " for update" : ""));
        return JsonSerializer.Deserialize<PricingConfiguration>((string)q.ExecuteScalar()!, Json)!;
    }

    public PricingConfiguration Update(long revision, Func<PricingConfiguration, PricingConfiguration> update, string actor)
    {
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        var current = Get(c, tx, locked: true);
        if (revision != current.Revision)
            throw new InvalidOperationException("Pricing configuration changed. Reload before saving.");
        var next = update(current) with { Revision = current.Revision + 1 };
        next.Validate();
        if (current.Tax.Categories.Any(old => !next.Tax.Categories.Any(c => c.Id == old.Id)))
        {
            using var check = Command(c, tx, "select distinct tax_category_id from studio_pos_catalog where tax_category_id is not null");
            using var reader = check.ExecuteReader();
            while (reader.Read())
                if (!next.Tax.Categories.Any(c => c.Id == reader.GetGuid(0)))
                    throw new ArgumentException("Reassign products using the category before removing it.");
        }
        Execute(c, tx, """
            update studio_pricing_configuration set revision=$1,configuration=$2::jsonb,updated_by=$3,updated_at=now()
            where singleton
            """, next.Revision, JsonSerializer.Serialize(next, Json), actor);
        tx.Commit();
        return next;
    }
}
