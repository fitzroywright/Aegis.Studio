using System.Security.Cryptography;
using System.Text;
using Aegis.Pos.Core;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Pos;
using Aegis.Studio.Web.Workflow;
using Npgsql;

namespace Aegis.Studio.Web.PublicApi;

internal sealed class MockGalleryCheckout(StudioDatabase database, StudioStore studio, StudioPosStore pos,
    IConfiguration configuration, IHostEnvironment environment)
{
    private const string Prefix = "PublicSite:MockGallery:";
    private static readonly HashSet<string> SyntheticProofs = new(StringComparer.OrdinalIgnoreCase)
    {
        "34bb47ce8218ded2023ec953f02ce34b7b30434cf1651537e976378a554c3199",
        "7f8ac7e88ef3400ed17763925f16b4b9fe3ed7f4eba38fe30657ecce43d76d87",
        "441491d3b084ffb3d2c799dffe97ee6a27a2b4db3256293bcc02a8436427c659"
    };

    public bool Claims(Guid publication) => configuration.GetValue<Guid?>(Prefix + "PublicationId") == publication;

    public void EnsureSchema()
    {
        using var connection = database.OpenConnection();
        if (!string.Equals(connection.Database, configuration[Prefix + "Database"], StringComparison.Ordinal))
            throw new InvalidOperationException("Mock gallery checkout requires an explicitly configured isolated database.");
        WorkflowStore.Sql(connection, null, """
            create table if not exists studio_mock_gallery_orders (
                publication_id uuid not null, client_id uuid not null, id uuid not null,
                sale_id uuid not null unique references studio_pos_sales(id),
                versions uuid[] not null, coupon text not null, expires_at timestamptz not null,
                status text not null check (status in ('AwaitingPayment','Processing','PendingVerification',
                    'Captured','Declined','Failed','Cancelled','Expired')),
                verify_after timestamptz, receipt text,
                primary key (publication_id, client_id, id)
            );
            """);
    }

    public object View(Guid publication, Guid client) => ExchangeSnapshot(publication, client).View;

    internal MockGalleryExchangeSnapshot ExchangeSnapshot(Guid publication, Guid client) =>
        WithGallery(publication, client, (connection, job, proofs, _) =>
    {
        var orders = Orders(connection, publication, client)
            .Select(order => Advance(connection, publication, client, order, proofs, null)).ToArray();
        var active = orders.FirstOrDefault(order => IsActive(order.Status) && order.Expires > DateTimeOffset.UtcNow);
        var purchased = orders.Where(order => order.Status == "Captured").SelectMany(order => order.Versions)
            .Where(proofs.ContainsKey).Distinct().ToArray();
        var view = new
        {
            eligibleVersions = proofs.Keys,
            purchasedVersions = purchased,
            openOrder = active is null ? null : Summary(active),
            latestReceipt = orders.FirstOrDefault(order => order.Status == "Captured")?.Receipt
        };
        return new MockGalleryExchangeSnapshot(view, purchased.ToDictionary(version => version.ToString("D"), version => proofs[version]));
    });

    public object Start(Guid publication, Guid client, MockGalleryCart cart) =>
        WithGallery(publication, client, (connection, job, proofs, product) =>
        {
            if (cart.Id == Guid.Empty || cart.Versions is not { Length: > 0 and <= 3 } ||
                cart.Versions.Distinct().Count() != cart.Versions.Length ||
                cart.Versions.Any(version => !proofs.ContainsKey(version)) || cart.Coupon?.Length > 80)
                throw new PublicApiException(400, "invalid_cart", "Choose available demo photographs and a valid coupon.");
            var versions = cart.Versions.Order().ToArray();
            var coupon = (cart.Coupon ?? "").Trim();
            var orders = Orders(connection, publication, client)
                .Select(order => Advance(connection, publication, client, order, proofs, null)).ToArray();
            if (orders.FirstOrDefault(order => order.Id == cart.Id) is { } prior)
            {
                if (!prior.Versions.SequenceEqual(versions) || prior.Coupon != coupon)
                    throw Conflict("This checkout reference already belongs to a different cart.");
                return Summary(prior);
            }
            if (orders.Any(order => order.Status == "Captured" && order.Versions.Intersect(versions).Any()))
                throw Conflict("Your cart contains a photograph you already purchased.");
            if (orders.Any(order => IsActive(order.Status) && order.Expires > DateTimeOffset.UtcNow))
                throw Conflict("Finish or cancel your open checkout before starting another.");

            var catalogueItem = new PosCatalogStore(database).GetAll(true).SingleOrDefault(item => item.Id == product);
            if (catalogueItem is not { IsActive: true, RequiresProduction: false } ||
                catalogueItem.Bundle is { Length: > 0 } || catalogueItem.Options is { Count: > 0 })
                throw new PublicApiException(503, "catalogue_unavailable", "The demo digital product is unavailable.");
            var key = SHA256.HashData(Encoding.UTF8.GetBytes($"{client:D}/{cart.Id:D}/{string.Join(',', versions)}/{coupon}"));
            var lines = versions.Select(_ => new CreateStudioSaleLineRequest(null, catalogueItem.Name, 0, 1,
                CatalogItemId: product)).ToArray();
            var request = new CreateStudioSaleRequest(lines, new Guid(key.AsSpan(0, 16)),
                Discounts: coupon.Length == 0 ? null : [new(CouponCode: coupon)]);
            var sale = pos.CreateMockGallerySale(job, publication, request, studio);
            var pricing = pos.GetMockGalleryPrice(sale.Id);
            if (pricing.Total <= 0 || pricing.Currency != "JMD")
                throw new PublicApiException(400, "invalid_checkout_price", "This demo checkout requires a positive JMD price and a customer-eligible coupon.");

            var order = new Order(cart.Id, sale.Id, versions, coupon, DateTimeOffset.UtcNow.AddMinutes(15),
                "AwaitingPayment", null, null);
            WorkflowStore.Sql(connection, null, """
                insert into studio_mock_gallery_orders
                    (publication_id,client_id,id,sale_id,versions,coupon,expires_at,status)
                values ($1,$2,$3,$4,$5,$6,$7,$8)
                """, publication, client, order.Id, order.SaleId, order.Versions, order.Coupon, order.Expires, order.Status);
            return Summary(order);
        });

    public object Status(Guid publication, Guid client, Guid id, string? scenario) =>
        WithGallery(publication, client, (connection, _, proofs, _) =>
        {
            var order = Orders(connection, publication, client).SingleOrDefault(order => order.Id == id) ??
                throw new PublicApiException(404, "order_unavailable", "The checkout is unavailable.");
            return Summary(Advance(connection, publication, client, order, proofs, scenario));
        });

    public string DownloadHash(Guid publication, Guid client, Guid version, string integration) =>
        WithGallery(publication, client, (connection, job, proofs, _) =>
        {
            if (!proofs.TryGetValue(version, out var hash) || !WorkflowStore.Exists(connection, null, """
                select exists(select 1 from studio_mock_gallery_orders
                    where publication_id=$1 and client_id=$2 and status='Captured' and $3=any(versions))
                """, publication, client, version))
                throw new PublicApiException(403, "payment_required", "This photograph has no verified demo purchase.");
            WorkflowStore.Sql(connection, null, """
                insert into studio_operational_audit(id,job_id,action,user_name,detail,created_at_utc)
                values($1,$2,'MockGalleryDownloadAuthorized',$3,$4,now())
                """, Guid.NewGuid(), job, integration, $"Published version {version:D}");
            return hash;
        });

    private T WithGallery<T>(Guid publication, Guid client,
        Func<NpgsqlConnection, Guid, Dictionary<Guid, string>, Guid, T> action)
    {
        if (!configuration.GetValue<bool>(Prefix + "Enabled") || !Claims(publication) ||
            !(environment.IsDevelopment() || environment.IsEnvironment("Demo")) ||
            configuration.GetValue<Guid?>(Prefix + "DigitalProductId") is not Guid product ||
            string.IsNullOrWhiteSpace(configuration[Prefix + "Database"]))
            throw Unavailable();
        using var connection = database.OpenConnection();
        if (!string.Equals(connection.Database, configuration[Prefix + "Database"], StringComparison.Ordinal))
            throw Unavailable();
        using var operation = new PosOperationLock(database, $"MockGallery:{publication:D}:{client:D}");
        var job = PublicV1Store.PublishedReferenceJob(connection, null, publication, client);
        var proofs = new Dictionary<Guid, string>();
        using (var query = WorkflowStore.Command(connection, null, """
            select distinct v.id, v.sha256
            from studio_workflow_publications p
            join studio_workflow_submissions s on s.id=p.submission_id and s.status='Approved'
            cross join lateral jsonb_array_elements(s.manifest) item
            join studio_asset_versions v on v.id=(item->>'versionId')::uuid and v.job_id=$2
            where p.id=$1 and p.job_id=$2
            """, publication, job))
        using (var rows = query.ExecuteReader())
            while (rows.Read())
            {
                var hash = rows.GetString(1);
                if (SyntheticProofs.Contains(hash)) proofs.Add(rows.GetGuid(0), hash.ToLowerInvariant());
            }
        if (proofs.Count == 0) throw Unavailable();
        return action(connection, job, proofs, product);
    }

    private Order Advance(NpgsqlConnection connection, Guid publication, Guid client, Order order,
        Dictionary<Guid, string> proofs, string? scenario)
    {
        var now = DateTimeOffset.UtcNow;
        var original = order;
        if (order.Status is "Processing" or "PendingVerification" && order.VerifyAfter <= now)
        {
            if (order.Versions.Any(version => !proofs.ContainsKey(version)))
                throw Unavailable();
            var price = pos.GetMockGalleryPrice(order.SaleId);
            // Replay after a process restart uses the same POS sale, amount and provider reference.
            Sale? sale;
            try
            {
                sale = pos.CompleteMockGallerySale(order.SaleId, price.Total, $"mock-gallery-{order.SaleId:N}");
            }
            catch (ArgumentException)
            {
                // A coupon can expire or reach its redemption limit between review and verification.
                sale = null;
            }
            if (sale is null) order = order with { Status = "Failed" };
            else
            {
                var receipt = new PosReceiptStore(database).GetOrCreate(sale, null, "Studio Mock Payment Gateway");
                order = order with { Status = "Captured", Receipt = receipt.ReceiptNumber };
            }
        }
        else if (IsActive(order.Status) && order.Expires <= now)
            order = order with { Status = "Expired" };
        else if (order.Status == "AwaitingPayment" && scenario is not null)
            order = scenario switch
            {
                "success" => order with { Status = "Processing", VerifyAfter = now },
                "delayed" => order with { Status = "PendingVerification", VerifyAfter = now.AddSeconds(3) },
                "timeout" => order with { Status = "PendingVerification", VerifyAfter = now.AddSeconds(8) },
                "declined" => order with { Status = "Declined" },
                "failed" => order with { Status = "Failed" },
                "cancelled" => order with { Status = "Cancelled" },
                _ => throw new PublicApiException(400, "invalid_scenario", "Choose a valid simulation.")
            };
        if (original != order)
            WorkflowStore.Sql(connection, null, """
                update studio_mock_gallery_orders set status=$4, verify_after=$5::timestamptz, receipt=$6
                where publication_id=$1 and client_id=$2 and id=$3
                """, publication, client, order.Id, order.Status, order.VerifyAfter, order.Receipt);
        return order;
    }

    private object Summary(Order order)
    {
        var price = pos.GetMockGalleryPrice(order.SaleId);
        return new
        {
            order.Id, order.Versions, order.Coupon, order.Status, order.Expires, order.Receipt,
            price.Currency, price.Original, price.Discount, price.Net, price.Tax, price.Total, taxes = price.TaxBreakdown
        };
    }

    private static List<Order> Orders(NpgsqlConnection connection, Guid publication, Guid client)
    {
        using var query = WorkflowStore.Command(connection, null, """
            select id,sale_id,versions,coupon,expires_at,status,verify_after,receipt
            from studio_mock_gallery_orders where publication_id=$1 and client_id=$2
            order by expires_at desc
            """, publication, client);
        using var rows = query.ExecuteReader();
        var orders = new List<Order>();
        while (rows.Read())
            orders.Add(new(rows.GetGuid(0), rows.GetGuid(1), rows.GetFieldValue<Guid[]>(2), rows.GetString(3),
                rows.GetFieldValue<DateTimeOffset>(4), rows.GetString(5),
                rows.IsDBNull(6) ? null : rows.GetFieldValue<DateTimeOffset>(6),
                rows.IsDBNull(7) ? null : rows.GetString(7)));
        return orders;
    }

    private static bool IsActive(string status) => status is "AwaitingPayment" or "Processing" or "PendingVerification";
    private static PublicApiException Unavailable() => new(404, "checkout_unavailable", "Demo checkout is unavailable.");
    private static PublicApiException Conflict(string message) => new(409, "checkout_conflict", message);
    private sealed record Order(Guid Id, Guid SaleId, Guid[] Versions, string Coupon, DateTimeOffset Expires,
        string Status, DateTimeOffset? VerifyAfter, string? Receipt);
}

internal sealed record MockGalleryCart(Guid Id, Guid[] Versions, string? Coupon);
internal sealed record MockGallerySimulation(string Scenario);
internal sealed record MockGalleryExchangeSnapshot(object View, IReadOnlyDictionary<string, string> Downloads);
