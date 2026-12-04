using System.Security.Cryptography;
using Aegis.Pos.Core;
using Aegis.Studio.Domain.Pricing;
using Aegis.Studio.Web.Finance;
using System.Text.Json;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Npgsql;
using Aegis.Studio.Web.Production;

namespace Aegis.Studio.Web.Pos;

public sealed partial class StudioPosStore
{
    public const string JobReferenceType = "StudioJob";
    public const string WalkInReferenceType = "WalkIn";
    internal const string MockGalleryReferenceType = "StudioMockGallery";
    private const string MockGalleryActor = "Studio Mock Payment Gateway";

    public static Guid? GetJobId(Sale sale) =>
        sale.ReferenceType == JobReferenceType && Guid.TryParse(sale.ReferenceId, out Guid id) ? id : null;

    internal static string WalkInReference(Guid launchToken) =>
        Convert.ToHexString(SHA256.HashData(launchToken.ToByteArray()));

    private readonly StudioDatabase database;
    private readonly PosAuditStore audit;

    private readonly IConfiguration? configuration;

    public StudioPosStore(StudioDatabase database, PosAuditStore audit, IConfiguration? configuration = null)
    {
        this.database = database;
        this.audit = audit;
        this.configuration = configuration;
    }

    public IReadOnlyList<Sale> GetForJob(Guid jobId)
        => GetSnapshots("where reference_type='StudioJob' and reference_id=$1", jobId.ToString("D")).Select(Rehydrate).ToList();

    public IReadOnlyList<Sale> GetCompletedWalkInSales(int offset) =>
        GetSnapshots("where reference_type='WalkIn' and status=2", null, offset).Select(Rehydrate).ToList();

    public IReadOnlyList<Sale> GetAll() => GetSnapshots(string.Empty, null).Select(Rehydrate).ToList();

    public Sale? Get(Guid saleId)
    {
        PersistedSale? snapshot = GetSnapshot(saleId);
        return snapshot is null ? null : Rehydrate(snapshot);
    }

    public Sale Create(Guid? jobId, CreateStudioSaleRequest request, StudioStore studio, string userId,
        bool allowPriceOverride = false, Guid? walkInLaunch = null, bool allowDiscount = false)
    {
        string referenceType = jobId.HasValue ? JobReferenceType : WalkInReferenceType;
        string referenceId = jobId is Guid referenceJob
            ? referenceJob.ToString("D")
            : WalkInReference(walkInLaunch ?? throw new ArgumentException("A walk-in checkout launch is required."));
        return CreateCore(jobId, request, studio, userId, allowPriceOverride, allowDiscount, referenceType, referenceId);
    }

    internal Sale CreateMockGallerySale(Guid job, Guid publication, CreateStudioSaleRequest request, StudioStore studio) =>
        CreateCore(job, request, studio, MockGalleryActor, false, true, MockGalleryReferenceType, publication.ToString("D"));

    internal PriceSnapshot GetMockGalleryPrice(Guid saleId) =>
        GetSnapshot(saleId) is { ReferenceType: MockGalleryReferenceType, Pricing: { } price }
            ? price : throw new InvalidOperationException("The demo price snapshot is unavailable.");

    private Sale CreateCore(Guid? jobId, CreateStudioSaleRequest request, StudioStore studio, string userId,
        bool allowPriceOverride, bool allowDiscount, string referenceType, string referenceId)
    {
        using var creationLock = request.ClientRequestId is Guid requestId
            ? new PosOperationLock(database, $"POSCreate:{referenceType}:{referenceId}:{requestId}")
            : null;
        if (request.ClientRequestId.HasValue)
        {
            using var connection = database.OpenConnection();
            using var command = CommercialTemplateStore.Command(connection, null,
                "select id from studio_pos_sales where reference_type=$1 and reference_id=$2 and client_request_id=$3",
                referenceType, referenceId, request.ClientRequestId.Value);
            if (command.ExecuteScalar() is Guid id) return Get(id)!;
        }

        var checkout = Price(jobId, request, studio, userId, allowPriceOverride, allowDiscount, referenceType != MockGalleryReferenceType);
        if (referenceType == MockGalleryReferenceType && checkout.Pricing is { Authority: > DiscountAuthority.Cashier })
            throw new ArgumentException("This coupon requires employee approval and is unavailable in customer checkout.");
        Sale sale = new(Guid.NewGuid(), referenceType, referenceId, checkout.CalculatedAt);
        var newIds = checkout.Lines.ToDictionary(line => line.Id, _ => Guid.NewGuid());
        foreach (var line in checkout.Lines) sale.AddLine(line with { Id = newIds[line.Id] });
        if (request.ExpectedTotal is decimal expected && sale.Total != expected)
            throw new InvalidOperationException("The sale total changed. Review the current prices before completing the sale.");
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        Save(sale, false, request.ClientRequestId, request.ApplyToJobBalance, request.Lines, checkout.Catalogue,
            existingConnection: c, existingTransaction: tx);
        if (checkout.Pricing is { } pricing)
        {
            CommercialTemplateStore.Execute(c, tx,
                "update studio_pos_sales set pricing_snapshot=$2::jsonb,pricing_workspace_id=$3::uuid where id=$1",
                sale.Id, JsonSerializer.Serialize(pricing.Snapshot with
                {
                    Lines = pricing.Snapshot.Lines.Select(line => line with
                    {
                        LineId = newIds[line.LineId],
                        Discounts = line.Discounts.Select(discount => discount with
                        {
                            Input = discount.Input with
                            {
                                EligibleLines = discount.Input.EligibleLines?.Select(id => newIds[id]).ToArray()
                            }
                        }).ToArray()
                    }).ToArray()
                }, PricingConfigurationStore.Json), checkout.Workspace);
            if (pricing.Authority > DiscountAuthority.Cashier)
                CommercialTemplateStore.Execute(c, tx,
                    "insert into studio_discount_approvals(sale_id,applied_by,required_level) values($1,$2,$3)",
                    sale.Id, userId, (int)pricing.Authority);
        }
        PosAuditStore.Record(c, tx, "SaleCreated", sale.Id, jobId, userId, sale.Total, $"{sale.Lines.Count} line(s)");
        tx.Commit();
        return sale;
    }

    public StudioPriceResult Preview(Guid? jobId, CreateStudioSaleRequest request, StudioStore studio, string actor,
        bool allowPriceOverride, bool allowDiscount) =>
        Price(jobId, request, studio, actor, allowPriceOverride, allowDiscount).Pricing
        ?? throw new ArgumentException("A settlement applies to an existing financial balance.");

    private Checkout Price(Guid? jobId, CreateStudioSaleRequest request, StudioStore studio, string actor,
        bool overridePrice, bool allowDiscount, bool useJobAgreements = true)
    {
        var job = jobId is Guid linked ? studio.GetJob(linked) ?? throw new KeyNotFoundException("Job was not found.") : null;
        if (request.Lines is not { Count: > 0 and <= 100 } ||
            request.Lines.Any(l => l.Quantity is < 1 or > 100000 || l.UnitPrice is < 0 or > 999999999 || l.OverrideUnitPrice is < 0 or > 999999999 ||
                string.IsNullOrWhiteSpace(l.Description) || l.Description.Length > 500))
            throw new ArgumentException("Supply valid sale lines and quantities.");
        var now = DateTimeOffset.UtcNow;
        if (request.ApplyToJobBalance)
        {
            if (job is null || request.Lines.Count != 1 || request.Lines[0] is not { Code: "BALANCE", Quantity: 1, CatalogItemId: null, AgreementId: null, DiscountPercent: 0 } ||
                request.Discounts is { Count: > 0 })
                throw new ArgumentException("Balance payments require one settlement line and a linked job.");
            var line = request.Lines[0];
            return new(now, [SaleLine.Create("BALANCE", line.Description, line.UnitPrice, 1)], [null], null, job.WorkspaceId);
        }
        if (job is null && request.Lines.Any(line => line.SourceAssetId.HasValue || line.AgreementId.HasValue))
            throw new ArgumentException("Agreements and approved images require a linked job.");

        using var c = database.OpenConnection();
        var config = PricingConfigurationStore.Get(c);
        var workspace = job?.WorkspaceId ?? AccountingStore.ActiveWorkspace(c, null, actor);
        var catalog = new PosCatalogStore(database).GetAll(true).ToDictionary(item => item.Id);
        var priced = new List<StudioPriceLine>();
        var frozenPrices = new Dictionary<Guid, PricedLine>();
        var descriptions = new List<(string Code, string Description)>();
        var frozen = new List<CatalogProductionSnapshot[]>();
        var discounts = new List<DiscountSelection>();
        var ids = new HashSet<Guid>();
        foreach (var line in request.Lines)
        {
            if (line.LineKey is Guid key && (key == Guid.Empty || !ids.Add(key)))
                throw new ArgumentException("Supply unique cart line identifiers.");
            var lineId = line.LineKey ?? Guid.NewGuid();
            var item = line.CatalogItemId is Guid id ? catalog.GetValueOrDefault(id) :
                catalog.Values.FirstOrDefault(p => p.Code.Equals(line.Code, StringComparison.OrdinalIgnoreCase));
            if (item is null)
            {
                if (line.CatalogItemId.HasValue || line.AgreementId.HasValue) throw new ArgumentException("The catalogue item is unavailable.");
                if (!overridePrice) throw new UnauthorizedAccessException("Manual charges require price-override permission.");
                priced.Add(new(new(lineId, line.UnitPrice, line.Quantity, new(TaxTreatment.Unrecorded)), null));
                descriptions.Add((line.Code ?? "", line.Description.Trim()));
                frozen.Add([]);
            }
            else
            {
                if (!item.IsActive && !line.AgreementId.HasValue) throw new ArgumentException("Catalogue item is inactive.");
                decimal? agreed = null;
                if (job is not null && useJobAgreements)
                {
                    using var price = CommercialTemplateStore.Command(c, null, """
                        select confirmed_unit_price,pricing_snapshot::text from studio_job_catalog_agreements
                        where job_id=$1 and catalog_item_id=$2 and confirmed_at is not null and sale_line_id is null
                            and ($3::uuid is null or id=$3) order by id limit 1
                        """, job.Id, item.Id, line.AgreementId);
                    using var agreement = price.ExecuteReader();
                    if (agreement.Read())
                    {
                        agreed = agreement.GetDecimal(0);
                        if (!agreement.IsDBNull(1))
                        {
                            var saved = JsonSerializer.Deserialize<PriceSnapshot>(agreement.GetString(1), PricingConfigurationStore.Json)!.Lines.Single();
                            if (line.Quantity != saved.Quantity)
                                throw new ArgumentException("The confirmed agreement must be sold in its agreed quantity.");
                            frozenPrices.Add(lineId, saved with { LineId = lineId });
                        }
                    }
                    if (line.AgreementId.HasValue && agreed is null)
                        throw new ArgumentException("The confirmed agreement is unavailable.");
                }
                var date = StudioPricing.BusinessDate(now);
                var input = agreed.HasValue
                    ? new PriceInput(lineId, agreed.Value, line.Quantity, new(TaxTreatment.Unrecorded), false)
                    : StudioPricing.CatalogueLine(config, catalog, item, lineId, line.OverrideUnitPrice, line.Quantity, date, workspace);
                if (line.OverrideUnitPrice.HasValue && (!overridePrice || agreed.HasValue))
                    throw new UnauthorizedAccessException("The price override is not permitted for this line.");
                priced.Add(new(input, item));
                descriptions.Add((item.Code, item.Name));
                var production = CatalogWorkOrders.Freeze(item, database);
                if (job is null && (item.RequiresProduction || production.Any(part => part.Product.RequiresProduction)))
                    throw new ArgumentException($"{item.Name} requires a linked job for production.");
                frozen.Add(production);
            }
            if (line.DiscountPercent != 0)
                discounts.Add(new(lineId, Kind: DiscountKind.Percentage, Value: line.DiscountPercent, Reason: line.DiscountReason));
        }

        foreach (var discount in request.Discounts ?? [])
        {
            if (discount.LineId is Guid id && !ids.Contains(id))
                throw new ArgumentException("The discount line is absent from the cart.");
            discounts.Add(discount);
        }

        var result = StudioPricing.Calculate(config, priced, discounts, actor, allowDiscount, job?.ClientId, workspace, now, frozenLines: frozenPrices);
        if (result.Snapshot.Total > 999999999m) throw new ArgumentException("The total exceeds the Studio checkout limit.");
        var saleLines = result.Snapshot.Lines.Select((line, index) =>
            new SaleLine(line.LineId, descriptions[index].Code, descriptions[index].Description,
                decimal.Round(line.Total / line.Quantity, 2, MidpointRounding.AwayFromZero), line.Quantity) { RecordedTotal = line.Total }).ToArray();
        var catalogue = result.Snapshot.Lines.Select((line, index) => priced[index].Product is { } item
            ? ((PosCatalogItem Item, decimal Net, CatalogProductionSnapshot[] Frozen)?)(item,
                decimal.Round(line.Net / line.Quantity, 2, MidpointRounding.AwayFromZero), frozen[index])
            : null).ToArray();
        return new(now, saleLines, catalogue, result, workspace);
    }

    private sealed record Checkout(DateTimeOffset CalculatedAt, SaleLine[] Lines,
        (PosCatalogItem Item, decimal Net, CatalogProductionSnapshot[] Frozen)?[] Catalogue,
        StudioPriceResult? Pricing, Guid? Workspace);

    public Sale Complete(Guid saleId, CompleteStudioSaleRequest request, string cashierUserId) =>
        CompleteCore(saleId, request, cashierUserId, mock: false);

    internal Sale CompleteMockGallerySale(Guid saleId, decimal amount, string reference) =>
        CompleteCore(saleId, new([new(TenderKind.Other, amount, reference)], null), MockGalleryActor, mock: true);

    private Sale CompleteCore(Guid saleId, CompleteStudioSaleRequest request, string cashierUserId, bool mock)
    {
        using var operationLock=new PosOperationLock(database,"POS:"+saleId.ToString("D"));
        PersistedSale snapshot = GetSnapshot(saleId) ?? throw new KeyNotFoundException("Sale was not found.");
        if (mock != (snapshot.ReferenceType == MockGalleryReferenceType))
            throw new UnauthorizedAccessException("This payment does not apply to this sale.");
        Sale sale = Rehydrate(snapshot);
        Guid? jobId = GetJobId(sale);
        using var jobLock = jobId.HasValue ? new PosOperationLock(database, "POSAgreement:" + jobId) : null;
        using(var agreementConnection=database.OpenConnection())
        using(var agreementGuard=CommercialTemplateStore.Command(agreementConnection,null,"select exists(select 1 from studio_catalog_line_snapshots snap join studio_pos_sale_lines l on l.id=snap.sale_line_id join studio_job_catalog_agreements a on a.id=snap.agreement_id where l.sale_id=$1 and a.sale_line_id is not null and a.sale_line_id<>l.id)",sale.Id))
            if((bool)agreementGuard.ExecuteScalar()!)throw new InvalidOperationException("This confirmed agreement was already sold. Refresh the order before taking payment.");
        if (sale.Status == SaleStatus.Voided) throw new InvalidOperationException("A voided sale cannot be completed.");
        if (request.Tenders is null || (request.Tenders.Count == 0 && sale.Total != 0))
            throw new InvalidOperationException("Choose at least one payment method.");
        if (request.Tenders.Count > 20) throw new ArgumentException("Use at most twenty payment methods.");
        if (!string.Equals(request.Currency, "JMD", StringComparison.OrdinalIgnoreCase))
            throw new ArgumentException("Studio checkout accepts JMD payments.");
        Tender[] tenders = request.Tenders.Select(x =>
        {
            if (!Enum.IsDefined(x.Kind)) throw new ArgumentException("Choose a valid payment method.");
            PaymentContext.ValidatePayment(x.Kind, x.Amount, x.Reference, x.CashReceived);
            return Tender.Create(x.Kind, x.Amount, x.Reference);
        }).ToArray();
        if (sale.Status == SaleStatus.Completed)
        {
            var recorded = sale.Tenders.Select(t => (t.Kind,t.Amount,t.Reference)).Order();
            var supplied = tenders.Select(t => (t.Kind,t.Amount,t.Reference)).Order();
            if (!AccountingStore.Same(sale.CashierUserId, cashierUserId) || !recorded.SequenceEqual(supplied))
                throw new InvalidOperationException("This sale has already been completed with different payment details.");
            return sale;
        }
        if (sale.Status == SaleStatus.Draft) sale.Submit(DateTimeOffset.UtcNow);
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        AccountingStore.LockRegister(c, tx);
        JobPaymentSummary? summary = null;
        if (jobId is Guid linkedJob)
        {
            using var jobRow = CommercialTemplateStore.Command(c, tx, "select id from studio_jobs where id=$1 for update", linkedJob);
            if (jobRow.ExecuteScalar() is null) throw new KeyNotFoundException("Job was not found.");
            summary = JobPaymentSummary.Read(c, tx, linkedJob);
            if (summary.Status is "Cancelled" or "Archived")
                throw new InvalidOperationException("This job is no longer eligible for payments.");
        }
        var session = mock ? null : RequireRegister();
        if (!mock && jobId is null && snapshot.Pricing is not null &&
            snapshot.PricingWorkspace != AccountingStore.ActiveWorkspace(c, tx, cashierUserId, request.TerminalId))
            throw new InvalidOperationException("The register location changed. Start a new sale to use its tax settings.");
        if (snapshot.AppliesToBalance && summary is not null)
        {
            if (summary.PendingBooking) throw new InvalidOperationException("Record this payment as a booking deposit.");
            if (sale.Total <= 0 || summary.Balance is not decimal balance || sale.Total > balance)
                throw new InvalidOperationException("The payment exceeds the remaining job balance. Refresh the job before posting.");
        }
        try { RequireDiscountApprovalAndRedeem(c, tx, sale.Id, snapshot.Pricing); }
        catch (InvalidOperationException error) when (mock)
        {
            throw new ArgumentException("The quoted discount is unavailable. Review a new cart.", error);
        }
        sale.Complete(tenders, DateTimeOffset.UtcNow, cashierUserId, session?.TerminalId ?? (mock ? "Mock Gallery" : "Unmanaged"));
        CommercialTemplateStore.Execute(c, tx, """
            update studio_pos_sales set pricing_register_id=$2,settlement_summary=$3::jsonb where id=$1
            """, sale.Id, session?.Id, snapshot.AppliesToBalance && summary is not null
                ? JsonSerializer.Serialize(summary, PricingConfigurationStore.Json) : null);
        Save(sale, true, snapshot.ClientRequestId, existingConnection: c, existingTransaction: tx);
        var kind = mock ? "MockGallerySale" : snapshot.AppliesToBalance ? "Settlement" : "Sale";
        foreach (var (tender, supplied) in tenders.Zip(request.Tenders))
            AccountingStore.PostEntry(c, tx, tender.Id, session?.Id, sale.Id, jobId, kind, tender.Kind,
                tender.Amount, cashierUserId, null, tender.Reference,
                tender.Kind == TenderKind.Cash ? supplied.CashReceived ?? tender.Amount : null);
        if (jobId is Guid job)
        {
            WriteJobFinancialEvent(c, tx, sale.Id, job, snapshot.AppliesToBalance ? "Payment" : "POS Sale",
                sale.Total, $"Sale {sale.Id}", sale.Tenders, cashierUserId);
            ProductionOrderLinker.Sync(c, tx, sale.Id, cashierUserId);
        }
        PosAuditStore.Record(c, tx, "SaleCompleted", sale.Id, jobId, cashierUserId, sale.Total,
            string.Join(", ", sale.Tenders.Select(t => $"{t.Kind}:{t.Amount:N2}")));
        tx.Commit();
        return sale;

        RegisterSession? RequireRegister()
        {
            var context = PaymentContext.Read(c, tx, configuration, cashierUserId, summary?.WorkspaceId, request.TerminalId);
            foreach (var tender in tenders) context.ValidateMethod(tender.Kind);
            return context.RequirePosting(c, tx, request.SessionId);
        }
    }

    public Sale Void(Guid saleId, string userId, string reason)
    {
        using var operationLock=new PosOperationLock(database,"POS:"+saleId.ToString("D"));
        PersistedSale snapshot = GetSnapshot(saleId) ?? throw new KeyNotFoundException("Sale was not found.");
        if (snapshot.ReferenceType == MockGalleryReferenceType)
            throw new InvalidOperationException("Use the demo checkout to manage this order.");
        Sale sale = Rehydrate(snapshot);
        sale.Void(userId, DateTimeOffset.UtcNow, reason);
        Save(sale, snapshot.FinancialEventPosted, snapshot.ClientRequestId);
        audit.Record("SaleVoided", sale.Id, GetJobId(sale), userId, sale.Total, reason);
        return sale;
    }

    public PosDiagnosticsSnapshot GetDiagnostics()
    {
        IReadOnlyList<Sale> sales = GetAll();
        return new PosDiagnosticsSnapshot(sales.Count, sales.Count(x => x.Status == SaleStatus.Draft), sales.Count(x => x.Status == SaleStatus.Completed), sales.Count(x => x.Status == SaleStatus.Voided), sales.Where(x => x.Status == SaleStatus.Completed).Sum(x => x.Total), sales.SelectMany(x => x.Refunds).Sum(x => x.Total), sales.OrderByDescending(x => x.CreatedAtUtc).FirstOrDefault()?.CreatedAtUtc);
    }

    private void Save(Sale sale, bool financialEventPosted, Guid? clientRequestId,bool? applyToBalance=null,IReadOnlyList<CreateStudioSaleLineRequest>? sourceLines=null,IReadOnlyList<(PosCatalogItem Item,decimal Net,CatalogProductionSnapshot[] Frozen)?>? catalogSnapshots=null, NpgsqlConnection? existingConnection=null, NpgsqlTransaction? existingTransaction=null)
    {
        using var ownedConnection = existingConnection is null ? database.OpenConnection() : null;
        var connection = existingConnection ?? ownedConnection!;
        using var ownedTransaction = existingTransaction is null ? connection.BeginTransaction() : null;
        var transaction = existingTransaction ?? ownedTransaction!;
        using (NpgsqlCommand command = connection.CreateCommand())
        {
            command.Transaction = transaction;
            command.CommandText = """
                insert into studio_pos_sales(id,reference_type,reference_id,created_at_utc,submitted_at_utc,completed_at_utc,voided_at_utc,voided_by,void_reason,cashier_user_id,terminal_id,status,financial_event_posted,client_request_id,applies_to_balance)
                values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,coalesce($15,false))
                on conflict(id) do update set submitted_at_utc=excluded.submitted_at_utc,completed_at_utc=excluded.completed_at_utc,voided_at_utc=excluded.voided_at_utc,voided_by=excluded.voided_by,void_reason=excluded.void_reason,cashier_user_id=excluded.cashier_user_id,terminal_id=excluded.terminal_id,status=excluded.status,financial_event_posted=excluded.financial_event_posted,client_request_id=excluded.client_request_id,applies_to_balance=coalesce($15,studio_pos_sales.applies_to_balance)
                """;
            object?[] values = [sale.Id,sale.ReferenceType,sale.ReferenceId,sale.CreatedAtUtc,(object?)sale.SubmittedAtUtc??DBNull.Value,(object?)sale.CompletedAtUtc??DBNull.Value,(object?)sale.VoidedAtUtc??DBNull.Value,(object?)sale.VoidedBy??DBNull.Value,(object?)sale.VoidReason??DBNull.Value,(object?)sale.CashierUserId??DBNull.Value,(object?)sale.TerminalId??DBNull.Value,(int)sale.Status,financialEventPosted,(object?)clientRequestId??DBNull.Value,(object?)applyToBalance??DBNull.Value];
            foreach (object? value in values) command.Parameters.AddWithValue(value ?? DBNull.Value);
            command.ExecuteNonQuery();
        }
        foreach (SaleLine line in sale.Lines)
        {
            using NpgsqlCommand command = connection.CreateCommand(); command.Transaction = transaction;
            command.CommandText = "insert into studio_pos_sale_lines(id,sale_id,code,description,unit_price,quantity,line_total) values ($1,$2,$3,$4,$5,$6,$7::numeric) on conflict(id) do nothing";
            command.Parameters.AddWithValue(line.Id); command.Parameters.AddWithValue(sale.Id); command.Parameters.AddWithValue(line.Code); command.Parameters.AddWithValue(line.Description); command.Parameters.AddWithValue(line.UnitPrice); command.Parameters.AddWithValue(line.Quantity); command.Parameters.AddWithValue((object?)line.RecordedTotal??DBNull.Value); command.ExecuteNonQuery();
        }
        if(sourceLines is not null)
        {
            for(int i=0;i<sourceLines.Count;i++)
            {
                var request=sourceLines[i];var line=sale.Lines.ElementAt(i);
                if(catalogSnapshots?[i] is {} frozen)
                {
                    CatalogWorkOrders.SnapshotLine(connection,transaction,line.Id,frozen.Item,frozen.Net,request.Specifications,frozen.Frozen);
                    if(request.AgreementId is Guid agreement)
                    {
                        using var agreementCheck=CommercialTemplateStore.Command(connection,transaction,"select count(*)::int from studio_job_catalog_agreements where id=$1 and job_id=$2 and catalog_item_id=$3 and quantity=$4 and sale_line_id is null and specifications is not distinct from $5",agreement,Guid.Parse(sale.ReferenceId),frozen.Item.Id,line.Quantity,request.Specifications);
                        if((int)agreementCheck.ExecuteScalar()! !=1)throw new ArgumentException("The agreed product changed or has already been sold. Refresh the order.");
                        CommercialTemplateStore.Execute(connection,transaction,"update studio_catalog_line_snapshots set agreement_id=$2 where sale_line_id=$1",line.Id,agreement);
                    }
                }
                if (sale.ReferenceType != JobReferenceType) continue;
                if(!ProductionOrderLinker.RequiresOutput(line.Code)&&request.SourceAssetId is null&&!(catalogSnapshots?[i]?.Frozen.Any(p=>p.Product.RequiresProduction)??false))continue;
                Guid? approved=null;
                if(request.SourceAssetId is Guid asset)
                {
                    using var source=new NpgsqlCommand("select approved_version_id from studio_media_assets where id=$1 and job_id=$2",connection,transaction);source.Parameters.AddWithValue(asset);source.Parameters.AddWithValue(Guid.Parse(sale.ReferenceId));
                    object? version=source.ExecuteScalar();if(version is null)throw new ArgumentException("Order image must belong to this job.");approved=version is Guid id?id:null;
                }
                using var binding=new NpgsqlCommand("insert into studio_pos_line_media(sale_line_id,asset_id,source_version_id) values($1,$2,$3) on conflict do nothing",connection,transaction);
                foreach(var v in new object?[]{line.Id,request.SourceAssetId,approved})binding.Parameters.AddWithValue(v??DBNull.Value);binding.ExecuteNonQuery();
            }
        }
        foreach (Tender tender in sale.Tenders)
        {
            using NpgsqlCommand command = connection.CreateCommand(); command.Transaction = transaction;
            command.CommandText = "insert into studio_pos_tenders(id,sale_id,kind,amount,reference) values ($1,$2,$3,$4,$5) on conflict(id) do nothing";
            command.Parameters.AddWithValue(tender.Id); command.Parameters.AddWithValue(sale.Id); command.Parameters.AddWithValue((int)tender.Kind); command.Parameters.AddWithValue(tender.Amount); command.Parameters.AddWithValue((object?)tender.Reference??DBNull.Value); command.ExecuteNonQuery();
        }
        foreach (Refund refund in sale.Refunds)
        {
            using (NpgsqlCommand command = connection.CreateCommand()) { command.Transaction=transaction; command.CommandText="insert into studio_pos_refunds(id,sale_id,reason,created_at_utc) values ($1,$2,$3,$4) on conflict(id) do nothing"; command.Parameters.AddWithValue(refund.Id); command.Parameters.AddWithValue(sale.Id); command.Parameters.AddWithValue(refund.Reason); command.Parameters.AddWithValue(refund.CreatedAtUtc); if (command.ExecuteNonQuery() == 0) continue; }
            foreach (RefundLine line in refund.Lines) { using NpgsqlCommand command=connection.CreateCommand(); command.Transaction=transaction; command.CommandText="insert into studio_pos_refund_lines(id,refund_id,sale_line_id,unit_price,quantity,line_total) values ($1,$2,$3,$4,$5,$6::numeric)"; command.Parameters.AddWithValue(Guid.NewGuid()); command.Parameters.AddWithValue(refund.Id); command.Parameters.AddWithValue(line.SaleLineId); command.Parameters.AddWithValue(line.UnitPrice); command.Parameters.AddWithValue(line.Quantity); command.Parameters.AddWithValue((object?)line.RecordedTotal??DBNull.Value); command.ExecuteNonQuery(); }
            foreach (Tender tender in refund.Tenders) { using NpgsqlCommand command=connection.CreateCommand(); command.Transaction=transaction; command.CommandText="insert into studio_pos_refund_tenders(id,refund_id,kind,amount,reference) values ($1,$2,$3,$4,$5)"; command.Parameters.AddWithValue(tender.Id); command.Parameters.AddWithValue(refund.Id); command.Parameters.AddWithValue((int)tender.Kind); command.Parameters.AddWithValue(tender.Amount); command.Parameters.AddWithValue((object?)tender.Reference??DBNull.Value); command.ExecuteNonQuery(); }
        }
        ownedTransaction?.Commit();
    }

    private IReadOnlyList<PersistedSale> GetSnapshots(string whereClause, string? referenceId, int? offset = null)
    {
        using NpgsqlConnection connection = database.OpenConnection(); using NpgsqlCommand command = connection.CreateCommand();
        command.CommandText = $"select id from studio_pos_sales {whereClause} order by created_at_utc desc, id desc";
        if (referenceId is not null) command.Parameters.AddWithValue(referenceId);
        if (offset.HasValue)
        {
            command.CommandText += " limit 51 offset @offset";
            command.Parameters.AddWithValue("offset", offset.Value);
        }
        using NpgsqlDataReader reader = command.ExecuteReader(); List<Guid> ids=[]; while(reader.Read()) ids.Add(reader.GetGuid(0)); reader.Close();
        return ids.Select(id => GetSnapshot(id)!).Where(x=>x is not null).ToList();
    }

    private PersistedSale? GetSnapshot(Guid saleId)
    {
        using NpgsqlConnection connection = database.OpenConnection(); using NpgsqlCommand command=connection.CreateCommand();
        command.CommandText="select id,reference_type,reference_id,created_at_utc,submitted_at_utc,completed_at_utc,voided_at_utc,voided_by,void_reason,cashier_user_id,terminal_id,status,financial_event_posted,client_request_id,applies_to_balance,pricing_snapshot::text,pricing_workspace_id from studio_pos_sales where id=$1"; command.Parameters.AddWithValue(saleId);
        using NpgsqlDataReader reader=command.ExecuteReader(); if(!reader.Read()) return null;
        PersistedSale header = new(reader.GetGuid(0),reader.GetString(1),reader.GetString(2),reader.GetFieldValue<DateTimeOffset>(3),reader.IsDBNull(4)?null:reader.GetFieldValue<DateTimeOffset>(4),reader.IsDBNull(5)?null:reader.GetFieldValue<DateTimeOffset>(5),reader.IsDBNull(6)?null:reader.GetFieldValue<DateTimeOffset>(6),reader.IsDBNull(7)?null:reader.GetString(7),reader.IsDBNull(8)?null:reader.GetString(8),reader.IsDBNull(9)?null:reader.GetString(9),reader.IsDBNull(10)?null:reader.GetString(10),(SaleStatus)reader.GetInt32(11),[],[],[],reader.GetBoolean(12),reader.IsDBNull(13)?null:reader.GetGuid(13)); header=header with{AppliesToBalance=reader.GetBoolean(14),Pricing=reader.IsDBNull(15)?null:JsonSerializer.Deserialize<PriceSnapshot>(reader.GetString(15), PricingConfigurationStore.Json),PricingWorkspace=reader.IsDBNull(16)?null:reader.GetGuid(16)};reader.Close();
        List<SaleLine> lines=[]; using(NpgsqlCommand q=connection.CreateCommand()){q.CommandText="select id,code,description,unit_price,quantity,line_total from studio_pos_sale_lines where sale_id=$1";q.Parameters.AddWithValue(saleId);using NpgsqlDataReader r=q.ExecuteReader();while(r.Read())lines.Add(new SaleLine(r.GetGuid(0),r.GetString(1),r.GetString(2),r.GetDecimal(3),r.GetInt32(4)){RecordedTotal=r.IsDBNull(5)?null:r.GetDecimal(5)});}
        List<Tender> tenders=[]; using(NpgsqlCommand q=connection.CreateCommand()){q.CommandText="select id,kind,amount,reference from studio_pos_tenders where sale_id=$1";q.Parameters.AddWithValue(saleId);using NpgsqlDataReader r=q.ExecuteReader();while(r.Read())tenders.Add(new Tender(r.GetGuid(0),(TenderKind)r.GetInt32(1),r.GetDecimal(2),r.IsDBNull(3)?null:r.GetString(3)));}
        List<PersistedRefund> refunds=[]; using(NpgsqlCommand q=connection.CreateCommand()){q.CommandText="select id,reason,created_at_utc from studio_pos_refunds where sale_id=$1 order by created_at_utc,id";q.Parameters.AddWithValue(saleId);using NpgsqlDataReader r=q.ExecuteReader();List<(Guid,string,DateTimeOffset)> rs=[];while(r.Read())rs.Add((r.GetGuid(0),r.GetString(1),r.GetFieldValue<DateTimeOffset>(2)));r.Close();foreach(var item in rs){List<RefundLine> refundLines=[];using(NpgsqlCommand l=connection.CreateCommand()){l.CommandText="select sale_line_id,unit_price,quantity,line_total from studio_pos_refund_lines where refund_id=$1";l.Parameters.AddWithValue(item.Item1);using NpgsqlDataReader lr=l.ExecuteReader();while(lr.Read())refundLines.Add(new RefundLine(lr.GetGuid(0),lr.GetDecimal(1),lr.GetInt32(2)){RecordedTotal=lr.IsDBNull(3)?null:lr.GetDecimal(3)});}List<Tender> refundTenders=[];using(NpgsqlCommand t=connection.CreateCommand()){t.CommandText="select id,kind,amount,reference from studio_pos_refund_tenders where refund_id=$1";t.Parameters.AddWithValue(item.Item1);using NpgsqlDataReader tr=t.ExecuteReader();while(tr.Read())refundTenders.Add(new Tender(tr.GetGuid(0),(TenderKind)tr.GetInt32(1),tr.GetDecimal(2),tr.IsDBNull(3)?null:tr.GetString(3)));}refunds.Add(new PersistedRefund(item.Item1,refundLines,refundTenders,item.Item2,item.Item3));}};
        return header with { Lines=lines, Tenders=tenders, Refunds=refunds };
    }

    private static Sale Rehydrate(PersistedSale snapshot)
    {
        Sale sale=new(snapshot.Id,snapshot.ReferenceType,snapshot.ReferenceId,snapshot.CreatedAtUtc); foreach(SaleLine line in snapshot.Lines)sale.AddLine(line); if(snapshot.Status!=SaleStatus.Draft)sale.Submit(snapshot.SubmittedAtUtc??snapshot.CreatedAtUtc); if(snapshot.Status==SaleStatus.Completed){sale.Complete(snapshot.Tenders,snapshot.CompletedAtUtc??snapshot.CreatedAtUtc,snapshot.CashierUserId??"Aegis.Studio",snapshot.TerminalId??"StudioWeb");foreach(PersistedRefund refund in snapshot.Refunds)sale.RecordRefund(new Refund(refund.Id,sale.Id,refund.Lines,refund.Tenders,refund.Reason,refund.CreatedAtUtc));}else if(snapshot.Status==SaleStatus.Voided)sale.Void(snapshot.VoidedBy??"Aegis.Studio",snapshot.VoidedAtUtc??snapshot.CreatedAtUtc,snapshot.VoidReason??"Voided"); return sale;
    }
}

public sealed record PersistedSale(Guid Id,string ReferenceType,string ReferenceId,DateTimeOffset CreatedAtUtc,DateTimeOffset? SubmittedAtUtc,DateTimeOffset? CompletedAtUtc,DateTimeOffset? VoidedAtUtc,string? VoidedBy,string? VoidReason,string? CashierUserId,string? TerminalId,SaleStatus Status,List<SaleLine> Lines,List<Tender> Tenders,List<PersistedRefund> Refunds,bool FinancialEventPosted,Guid? ClientRequestId=null,bool AppliesToBalance=false,PriceSnapshot? Pricing=null,Guid? PricingWorkspace=null);
public sealed record PersistedRefund(Guid Id,List<RefundLine> Lines,List<Tender> Tenders,string Reason,DateTimeOffset CreatedAtUtc);
public sealed record CreateStudioSaleRequest(IReadOnlyList<CreateStudioSaleLineRequest> Lines,Guid? ClientRequestId=null,bool ApplyToJobBalance=false,decimal? ExpectedTotal=null,IReadOnlyList<DiscountSelection>? Discounts=null);
public sealed record CreateStudioSaleLineRequest(string? Code,string Description,decimal UnitPrice,int Quantity,Guid? SourceAssetId=null,Guid? CatalogItemId=null,string? Specifications=null,decimal DiscountPercent=0,Guid? AgreementId=null,Guid? LineKey=null,decimal? OverrideUnitPrice=null,string? DiscountReason=null);
public sealed record CompleteStudioSaleRequest(IReadOnlyList<StudioTenderRequest> Tenders,string? TerminalId,Guid? SessionId=null,string Currency="JMD");
public sealed record StudioTenderRequest(TenderKind Kind,decimal Amount,string? Reference,decimal? CashReceived=null);
public sealed record VoidStudioSaleRequest(string Reason,Guid? OperationId=null);
public sealed record RefundStudioSaleRequest(IReadOnlyList<RefundStudioSaleLineRequest> Lines,IReadOnlyList<StudioTenderRequest> Tenders,string Reason,Guid? OperationId=null);
public sealed record RefundStudioSaleLineRequest(Guid SaleLineId,decimal UnitPrice,int Quantity);
public sealed record PosDiagnosticsSnapshot(int TotalSales,int DraftSales,int CompletedSales,int VoidedSales,decimal GrossCompleted,decimal Refunded,DateTimeOffset? LastSaleAtUtc);

