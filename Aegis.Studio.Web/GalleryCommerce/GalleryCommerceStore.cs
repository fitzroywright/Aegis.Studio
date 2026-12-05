using System.Data;
using System.Net.Mail;
using System.Security.Cryptography;
using System.Text.Json;
using Aegis.Studio.Domain.Pricing;
using Aegis.Studio.Web.Finance;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Pos;
using Aegis.Studio.Web.PublicApi;
using Npgsql;
using static Aegis.Studio.Web.Workflow.WorkflowStore;

namespace Aegis.Studio.Web.GalleryCommerce;

internal sealed record GalleryOffer(Guid ProductId, string Fulfillment);
internal sealed record GalleryStoreSettings(bool Enabled, GalleryOffer[] Offers);
internal sealed record GalleryCartLine(Guid VersionId, Guid ProductId, int Quantity, string? Size = null,
    string? Finish = null, GalleryPrintCrop? Crop = null);
internal sealed record GalleryPrintCrop(decimal Left, decimal Top, decimal Width, decimal Height)
{
    public static readonly GalleryPrintCrop FullFrame = new(0, 0, 1, 1);
    public bool Valid => Left is >= 0 and <= 1 && Top is >= 0 and <= 1 && Width is > 0 and <= 1 &&
        Height is > 0 and <= 1 && Width <= 1 - Left && Height <= 1 - Top;
}
internal sealed record GalleryDelivery(string Method, string ContactName, string Destination, string? Telephone = null);
internal sealed record GalleryCart(Guid Id, string Email, GalleryCartLine[] Lines, GalleryDelivery? Delivery = null);
internal sealed record GalleryOrderLine(Guid Id, Guid VersionId, Guid? AssetId, string FileName, Guid ProductId, string ProductName,
    string Fulfillment, int Quantity, string? Size, string? Finish, GalleryPrintCrop? Crop);
internal sealed record GalleryStoreProduct(Guid Id, string Name, string Fulfillment, decimal UnitTotal, string[] Sizes, string[] Finishes);
internal sealed record GalleryFrozenOrder(Guid Id, Guid Publication, Guid Client, Guid Job, string Email,
    GalleryOrderLine[] Lines, GalleryDelivery? Delivery, PriceSnapshot Price);
internal sealed record GalleryOrderView(Guid Id, string Status, PriceSnapshot Price, GalleryOrderLine[] Lines,
    string? Receipt, Guid[] Downloads, string? Fulfillment, string? LabStatus, string? Tracking, bool PaymentReview);
internal sealed record GalleryStoreView(bool Enabled, GalleryStoreProduct[] Products, Guid[] EligibleVersions, GalleryOrderView[] Orders);
internal sealed record GalleryAttempt(Guid Id, Guid OrderId, string Provider, string Mode, string Reference, long ExpectedAmountMinor,
    string Currency, string State, string? TransactionReference, string? CheckoutUrl, bool RefundRequested);
internal sealed record GalleryPrintOrder(Guid OrderId, Guid JobId, string JobTitle, GalleryOrderLine[] Lines, GalleryDelivery? Delivery,
    string Status, bool PaymentHold);

internal sealed class GalleryCommerceStore(StudioDatabase database, TimeProvider time)
{
    internal const string Digital = "Digital", Studio = "Studio", Lab = "Lab";
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private static readonly GalleryStoreSettings Closed = new(false, []);

    internal void EnsureSchema()
    {
        using var connection = database.OpenConnection();
        Sql(connection, null, """
            create table if not exists studio_gallery_store_settings(
                publication_id uuid primary key, settings jsonb not null);
            create table if not exists studio_gallery_gateway_settings(
                id integer primary key check(id=1), provider text not null, mode text not null);
            create table if not exists studio_gallery_orders(
                id uuid primary key, publication_id uuid not null, client_id uuid not null, job_id uuid not null,
                fingerprint text not null, snapshot jsonb not null, status text not null default 'Open',
                payment_review boolean not null default false, created_at timestamptz not null default now());
            create index if not exists studio_gallery_orders_owner on studio_gallery_orders(publication_id,client_id,created_at desc);
            create table if not exists studio_gallery_payment_attempts(
                id uuid primary key, order_id uuid not null references studio_gallery_orders(id),
                provider text not null, mode text not null, reference text not null unique, amount_minor bigint not null check(amount_minor>0),
                currency text not null, state text not null, transaction_reference text, checkout_url text,
                refund_requested boolean not null default false, created_at timestamptz not null default now(),
                unique(provider,mode,transaction_reference));
            alter table studio_gallery_payment_attempts add column if not exists verify_version bigint not null default 0;
            alter table studio_gallery_payment_attempts add column if not exists applied_version bigint not null default 0;
            create index if not exists studio_gallery_attempts_order on studio_gallery_payment_attempts(order_id,created_at desc);
            create table if not exists studio_gallery_verified_webhooks(
                attempt_id uuid not null references studio_gallery_payment_attempts(id), event_id uuid not null,
                verified_at timestamptz not null default now(), primary key(attempt_id,event_id));
            create table if not exists studio_gallery_sales(
                order_id uuid primary key references studio_gallery_orders(id),
                attempt_id uuid not null unique references studio_gallery_payment_attempts(id),
                receipt text not null unique, amount_minor bigint not null, currency text not null,
                captured_at timestamptz not null default now(), refunded_at timestamptz);
            create table if not exists studio_gallery_download_grants(
                order_id uuid not null references studio_gallery_sales(order_id), version_id uuid not null,
                primary key(order_id,version_id));
            create table if not exists studio_gallery_print_work_orders(
                order_id uuid primary key references studio_gallery_sales(order_id), status text not null,
                updated_by text not null default 'gallery-payment', updated_at timestamptz not null default now());
            create table if not exists studio_gallery_lab_orders(
                order_id uuid primary key references studio_gallery_sales(order_id), status text not null,
                lab_reference text, tracking text, updated_at timestamptz not null default now());
            create table if not exists studio_gallery_receipt_outbox(
                order_id uuid primary key references studio_gallery_sales(order_id),
                queued_at timestamptz not null default now(), handed_off_at timestamptz);
            """);
    }

    internal GalleryGatewaySelection Gateway()
    {
        using var connection = database.OpenConnection();
        return Gateway(connection, null);
    }

    private static GalleryGatewaySelection Gateway(NpgsqlConnection connection, NpgsqlTransaction? transaction)
    {
        using var query = Command(connection, transaction, "select provider,mode from studio_gallery_gateway_settings where id=1");
        using var rows = query.ExecuteReader();
        return rows.Read() ? new(rows.GetString(0), rows.GetString(1)) : GalleryGatewaySelection.Disabled;
    }

    internal void SaveGateway(GalleryGatewaySelection selection)
    {
        using var connection = database.OpenConnection();
        Sql(connection, null, """
            insert into studio_gallery_gateway_settings(id,provider,mode) values(1,$1,$2)
            on conflict(id) do update set provider=excluded.provider,mode=excluded.mode
            """, selection.Provider, selection.Mode);
    }

    internal GalleryStoreSettings Settings(Guid job, Guid publication)
    {
        using var connection = database.OpenConnection();
        RequireJobPublication(connection, null, job, publication);
        return Settings(connection, null, publication);
    }

    internal GalleryStoreSettings SaveSettings(Guid job, Guid publication, GalleryStoreSettings settings, bool labEnabled)
    {
        if (settings.Offers is not { Length: <= 100 } ||
            settings.Offers.Any(offer => offer is null || offer.ProductId == Guid.Empty ||
                offer.Fulfillment is not (Digital or Studio or Lab) || (offer.Fulfillment == Lab && !labEnabled)) ||
            settings.Offers.Select(offer => offer.ProductId).Distinct().Count() != settings.Offers.Length ||
            (settings.Enabled && settings.Offers.Length == 0))
            throw new ArgumentException("Select valid individual products and fulfillment options before opening this store.");

        using var connection = database.OpenConnection();
        using var transaction = connection.BeginTransaction();
        RequireJobPublication(connection, transaction, job, publication);
        var catalog = Catalog(connection, transaction, settings.Offers.Select(x => x.ProductId).ToArray());
        if (settings.Enabled && settings.Offers.Any(offer =>
            !catalog.TryGetValue(offer.ProductId, out var product) || !Sellable(product, offer, labEnabled)))
            throw new ArgumentException("Choose active digital products or print products with Size and Finish options.");

        Sql(connection, transaction, """
            insert into studio_gallery_store_settings(publication_id,settings) values($1,$2::jsonb)
            on conflict(publication_id) do update set settings=excluded.settings
            """, publication, Serialize(settings));
        transaction.Commit();
        return settings;
    }

    internal GalleryStoreView View(Guid publication, Guid client, bool catalogAvailable, bool labEnabled)
    {
        using var connection = database.OpenConnection();
        using var transaction = connection.BeginTransaction(IsolationLevel.RepeatableRead);
        var job = PublicV1Store.PublishedReferenceJob(connection, transaction, publication, client);
        var settings = Settings(connection, transaction, publication);
        var orders = Orders(connection, transaction, publication, client);
        if (!settings.Enabled || !catalogAvailable || Gateway(connection, transaction).Provider == "disabled")
            return new(false, [], [], orders);

        var catalog = Catalog(connection, transaction, settings.Offers.Select(x => x.ProductId).ToArray());
        var configuration = PricingConfigurationStore.Get(connection, transaction);
        var workspace = Workspace(connection, transaction, job);
        var now = time.GetUtcNow();
        var products = settings.Offers.Where(offer => catalog.TryGetValue(offer.ProductId, out var product) && Sellable(product, offer, labEnabled))
            .Select(offer =>
            {
                var item = catalog[offer.ProductId];
                var price = PricingEngine.Calculate([StudioPricing.CatalogueLine(configuration, catalog, item, item.Id,
                    null, 1, StudioPricing.BusinessDate(now), workspace)], [], "JMD", 2, now);
                return new GalleryStoreProduct(item.Id, item.Name, offer.Fulfillment, price.Total, Options(item, "Size"), Options(item, "Finish"));
            }).Where(product => product.UnitTotal > 0).ToArray();
        return new(products.Length > 0, products, products.Length == 0 ? [] : ApprovedPhotos(connection, transaction, publication, job).Keys.ToArray(), orders);
    }

    internal GalleryOrderView Create(Guid publication, Guid client, GalleryCart cart, bool labEnabled)
    {
        if (cart.Id == Guid.Empty || cart.Lines is not { Length: > 0 and <= 50 } ||
            cart.Lines.Any(line => line is null || line.VersionId == Guid.Empty || line.ProductId == Guid.Empty || line.Quantity is < 1 or > 100) ||
            cart.Email is not { Length: > 0 and <= 254 } || !MailAddress.TryCreate(cart.Email, out var email) || email.Address != cart.Email)
            throw new ArgumentException("Choose up to 50 gallery items and use a verified email address.");

        using var connection = database.OpenConnection();
        using var transaction = connection.BeginTransaction();
        var job = PublicV1Store.PublishedReferenceJob(connection, transaction, publication, client);
        var requestHash = Convert.ToHexString(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(cart, Json)));
        Scalar(connection, transaction, "select pg_advisory_xact_lock(hashtextextended($1,0))", "gallery-cart:" + cart.Id);
        var prior = Scalar(connection, transaction, "select fingerprint from studio_gallery_orders where id=$1 and publication_id=$2 and client_id=$3",
            cart.Id, publication, client) as string;
        if (prior is not null)
        {
            if (prior != requestHash) throw Conflict("This order reference belongs to a different cart.");
            return ViewOrder(connection, transaction, ReadOrder(connection, transaction, cart.Id));
        }
        if (Exists(connection, transaction, "select exists(select 1 from studio_gallery_orders where id=$1)", cart.Id))
            throw Conflict("Start a new gallery cart.");

        var settings = Settings(connection, transaction, publication);
        if (!settings.Enabled || Gateway(connection, transaction).Provider == "disabled")
            throw new PublicApiException(404, "store_closed", "This gallery store is closed.");
        var offers = settings.Offers.ToDictionary(x => x.ProductId);
        var catalog = Catalog(connection, transaction, cart.Lines.Select(x => x.ProductId).Distinct().ToArray());
        var approved = ApprovedPhotos(connection, transaction, publication, job);
        var configuration = PricingConfigurationStore.Get(connection, transaction);
        var workspace = Workspace(connection, transaction, job);
        var now = time.GetUtcNow();
        var lines = new List<GalleryOrderLine>();
        var inputs = new List<PriceInput>();
        foreach (var line in cart.Lines)
        {
            if (!approved.TryGetValue(line.VersionId, out var photo) ||
                !offers.TryGetValue(line.ProductId, out var offer) || !catalog.TryGetValue(line.ProductId, out var item) ||
                !Sellable(item, offer, labEnabled))
                throw new ArgumentException("One of these photos or products is no longer for sale.");

            var print = offer.Fulfillment != Digital;
            var size = print ? Choice(item, "Size", line.Size) : null;
            var finish = print ? Choice(item, "Finish", line.Finish) : null;
            var crop = print ? line.Crop ?? GalleryPrintCrop.FullFrame : null;
            if (crop is { Valid: false } || (!print && (line.Quantity != 1 || line.Crop is not null || line.Size is not null || line.Finish is not null)))
                throw new ArgumentException("Use one digital licence per photo and a valid crop for each print.");

            var id = Guid.NewGuid();
            lines.Add(new(id, line.VersionId, photo.Asset, photo.FileName, item.Id, item.Name, offer.Fulfillment, line.Quantity, size, finish, crop));
            inputs.Add(StudioPricing.CatalogueLine(configuration, catalog, item, id, null, line.Quantity,
                StudioPricing.BusinessDate(now), workspace));
        }
        if (lines.Where(line => line.Fulfillment == Digital).GroupBy(line => line.VersionId).Any(group => group.Count() > 1))
            throw new ArgumentException("Choose only one digital licence per photograph.");
        var delivery = Delivery(cart.Delivery, lines.Any(line => line.Fulfillment != Digital));
        var price = PricingEngine.Calculate(inputs, [], "JMD", 2, now);
        if (price.Total <= 0 || price.Total > long.MaxValue / 100m)
            throw new ArgumentException("This order is outside the gallery payment limits.");
        var order = new GalleryFrozenOrder(cart.Id, publication, client, job, cart.Email, lines.ToArray(), delivery, price);
        Sql(connection, transaction, """
            insert into studio_gallery_orders(id,publication_id,client_id,job_id,fingerprint,snapshot)
            values($1,$2,$3,$4,$5,$6::jsonb)
            """, order.Id, publication, client, job, requestHash, Serialize(order));
        transaction.Commit();
        return new(order.Id, "Open", price, order.Lines, null, [], null, null, null, false);
    }

    internal GalleryOrderView Order(Guid publication, Guid client, Guid id)
    {
        using var connection = database.OpenConnection();
        using var transaction = connection.BeginTransaction(IsolationLevel.RepeatableRead);
        PublicV1Store.PublishedReferenceJob(connection, transaction, publication, client);
        var order = ReadOrder(connection, transaction, id, publication, client);
        return ViewOrder(connection, transaction, order);
    }

    internal GalleryOrderView StaffOrder(Guid id)
    {
        using var connection = database.OpenConnection();
        using var transaction = connection.BeginTransaction(IsolationLevel.RepeatableRead);
        return ViewOrder(connection, transaction, ReadOrder(connection, transaction, id));
    }

    internal (GalleryAttempt Attempt, GalleryFrozenOrder Order, bool Created) ReserveAttempt(Guid publication, Guid client, Guid id)
    {
        using var connection = database.OpenConnection();
        using var transaction = connection.BeginTransaction();
        PublicV1Store.PublishedReferenceJob(connection, transaction, publication, client);
        var order = ReadOrder(connection, transaction, id, publication, client, locked: true);
        var status = (string)Scalar(connection, transaction, "select status from studio_gallery_orders where id=$1", id)!;
        if (status != "Open")
            throw Conflict("This order already has a payment.");
        Sql(connection, transaction, """
            update studio_gallery_payment_attempts set state='StartFailed'
            where order_id=$1 and state='Starting' and transaction_reference is null and created_at<now()-interval '2 minutes'
            """, id);
        var prior = LatestAttempt(connection, transaction, id);
        if (prior is not null && prior.State is not ("Declined" or "StartFailed"))
            return (prior, order, false);
        if (!Settings(connection, transaction, publication).Enabled ||
            order.Lines.Any(line => !PublicV1Store.ContainsVersion(connection, transaction, publication, order.Job, line.VersionId)))
            throw Conflict("This gallery or its offered photographs have changed. Start a new cart.");
        var selection = Gateway(connection, transaction);
        if (selection.Provider == "disabled")
            throw new GalleryPaymentUnavailableException("Gallery payments are disabled.");
        var attempt = new GalleryAttempt(Guid.NewGuid(), id, selection.Provider, selection.Mode,
            Convert.ToHexString(RandomNumberGenerator.GetBytes(8)),
            decimal.ToInt64(order.Price.Total * 100m), order.Price.Currency, "Starting", null, null, false);
        Sql(connection, transaction, """
            insert into studio_gallery_payment_attempts(id,order_id,provider,mode,reference,amount_minor,currency,state)
            values($1,$2,$3,$4,$5,$6,$7,$8)
            """, attempt.Id, id, attempt.Provider, attempt.Mode, attempt.Reference, attempt.ExpectedAmountMinor, attempt.Currency, attempt.State);
        transaction.Commit();
        return (attempt, order, true);
    }

    internal void SaveCheckout(GalleryAttempt attempt, GalleryHostedPayment hosted)
    {
        using var connection = database.OpenConnection();
        if (Scalar(connection, null, """
            update studio_gallery_payment_attempts set transaction_reference=$2,checkout_url=$3,state='Pending'
            where id=$1 and state='Starting' and transaction_reference is null returning true
            """, attempt.Id, hosted.TransactionReference, hosted.CheckoutUrl.AbsoluteUri) is not true)
            throw Conflict("The checkout attempt expired before its payment link was saved.");
    }

    internal void FailStart(Guid attempt)
    {
        using var connection = database.OpenConnection();
        Sql(connection, null, """
            update studio_gallery_payment_attempts set state='StartFailed'
            where id=$1 and state='Starting' and transaction_reference is null
            """, attempt);
    }

    internal long BeginVerification(Guid attempt)
    {
        using var connection = database.OpenConnection();
        return (long)Scalar(connection, null, """
            update studio_gallery_payment_attempts set verify_version=verify_version+1 where id=$1 returning verify_version
            """, attempt)!;
    }

    internal GalleryAttempt? LatestAttempt(Guid publication, Guid client, Guid order)
    {
        using var connection = database.OpenConnection();
        PublicV1Store.PublishedReferenceJob(connection, null, publication, client);
        ReadOrder(connection, null, order, publication, client);
        return LatestAttempt(connection, null, order);
    }

    internal GalleryAttempt? FindAttempt(string provider, string mode, string reference)
    {
        using var connection = database.OpenConnection();
        return ReadAttempt(connection, null, "provider=$1 and mode=$2 and reference=$3", provider, mode, reference);
    }

    internal bool WebhookVerified(Guid attempt, Guid eventId)
    {
        using var connection = database.OpenConnection();
        return Exists(connection, null, """
            select exists(select 1 from studio_gallery_verified_webhooks where attempt_id=$1 and event_id=$2)
            """, attempt, eventId);
    }

    internal void MarkWebhookVerified(Guid attempt, Guid eventId)
    {
        using var connection = database.OpenConnection();
        Sql(connection, null, """
            insert into studio_gallery_verified_webhooks(attempt_id,event_id) values($1,$2) on conflict do nothing
            """, attempt, eventId);
    }

    internal GalleryAttempt? PaidAttempt(Guid order)
    {
        using var connection = database.OpenConnection();
        return ReadAttempt(connection, null, "id=(select attempt_id from studio_gallery_sales where order_id=$1)", order);
    }

    internal bool ReserveRefund(GalleryAttempt attempt)
    {
        using var connection = database.OpenConnection();
        return Scalar(connection, null, """
            update studio_gallery_payment_attempts set refund_requested=true
            where id=$1 and state='Captured' and not refund_requested returning true
            """, attempt.Id) is true;
    }

    internal void Reconcile(GalleryAttempt attempt, GalleryPaymentObservation observation, long verification)
    {
        if (observation.Reference != attempt.Reference || observation.TransactionReference != attempt.TransactionReference ||
            observation.AmountMinor != attempt.ExpectedAmountMinor || observation.Currency != attempt.Currency)
            throw Conflict("Verified payment details do not match the saved order.");

        using var connection = database.OpenConnection();
        using var transaction = connection.BeginTransaction();
        var order = ReadOrder(connection, transaction, attempt.OrderId, locked: true);
        var stored = ReadAttempt(connection, transaction, "id=$1", attempt.Id) ?? throw Conflict("The payment attempt is missing.");
        var applied = (long)Scalar(connection, transaction,
            "select applied_version from studio_gallery_payment_attempts where id=$1", attempt.Id)!;
        if (verification <= applied)
            return;
        Sql(connection, transaction, "update studio_gallery_payment_attempts set applied_version=$2 where id=$1", attempt.Id, verification);
        var capturedBy = Scalar(connection, transaction, "select attempt_id from studio_gallery_sales where order_id=$1", order.Id) as Guid?;
        var next = observation.State.ToString();
        if (stored.State == "Refunded" ||
            ((stored.State is "Captured" or "RefundPending" or "Restricted") && observation.State is GalleryPaymentState.Pending or GalleryPaymentState.Declined) ||
            (stored.State == "Declined" && observation.State == GalleryPaymentState.Pending))
        {
            transaction.Commit();
            return;
        }

        Sql(connection, transaction, "update studio_gallery_payment_attempts set state=$2 where id=$1", attempt.Id, next);
        if (capturedBy is Guid otherAttempt && otherAttempt != attempt.Id)
        {
            if (observation.State == GalleryPaymentState.Captured)
                Sql(connection, transaction, "update studio_gallery_orders set payment_review=true where id=$1", order.Id);
            transaction.Commit();
            return;
        }

        if (observation.State == GalleryPaymentState.Captured && capturedBy is null)
            Capture(connection, transaction, order, attempt);
        else if (capturedBy == attempt.Id && observation.State == GalleryPaymentState.Refunded)
        {
            Sql(connection, transaction, "update studio_gallery_sales set refunded_at=coalesce(refunded_at,now()) where order_id=$1", order.Id);
            SetStatus(connection, transaction, order.Id, "Refunded");
        }
        else if (capturedBy == attempt.Id && (observation.State is GalleryPaymentState.RefundPending or GalleryPaymentState.Restricted))
            SetStatus(connection, transaction, order.Id, "Restricted");
        else if (capturedBy == attempt.Id && observation.State == GalleryPaymentState.Captured)
            SetStatus(connection, transaction, order.Id, "Paid");
        else if (capturedBy is null && (observation.State is GalleryPaymentState.Restricted or GalleryPaymentState.RefundPending or GalleryPaymentState.Refunded))
            Sql(connection, transaction, "update studio_gallery_orders set payment_review=true where id=$1", order.Id);
        transaction.Commit();
    }

    internal Guid[] Downloads(Guid publication, Guid client, Guid orderId, Guid? version = null)
    {
        using var connection = database.OpenConnection();
        using var transaction = connection.BeginTransaction(IsolationLevel.RepeatableRead);
        var job = PublicV1Store.PublishedReferenceJob(connection, transaction, publication, client);
        var order = ReadOrder(connection, transaction, orderId, publication, client);
        var approved = ApprovedPhotos(connection, transaction, publication, job);
        var grants = Grants(connection, transaction, order.Id).Where(approved.ContainsKey).ToArray();
        if (version is Guid photo)
            grants = grants.Where(id => id == photo).ToArray();
        if (grants.Length == 0)
            throw new PublicApiException(403, "purchase_required", "A verified purchase is required for this download.");
        return grants;
    }

    internal GalleryPrintOrder[] PrintOrders(Guid[] jobs)
    {
        using var connection = database.OpenConnection();
        using var query = Command(connection, null, """
            select o.snapshot::text,w.status,o.status!='Paid',j.title
            from studio_gallery_print_work_orders w join studio_gallery_orders o on o.id=w.order_id
            join studio_jobs j on j.id=o.job_id
            where o.job_id=any($1) order by o.created_at desc,o.id desc limit 100
            """, jobs);
        using var rows = query.ExecuteReader();
        var result = new List<GalleryPrintOrder>();
        while (rows.Read())
        {
            var order = Deserialize<GalleryFrozenOrder>(rows.GetString(0));
            result.Add(new(order.Id, order.Job, rows.GetString(3), order.Lines.Where(x => x.Fulfillment == Studio).ToArray(), order.Delivery,
                rows.GetString(1), rows.GetBoolean(2)));
        }
        return result.ToArray();
    }

    internal void UpdatePrintOrder(Guid job, Guid id, string status, string actor)
    {
        if (status is not ("Queued" or "InProduction" or "ReadyForPickup" or "Shipped" or "Completed" or "Cancelled"))
            throw new ArgumentException("Choose a valid fulfillment status.");
        using var connection = database.OpenConnection();
        using var transaction = connection.BeginTransaction();
        var order = ReadOrder(connection, transaction, id, locked: true);
        if (order.Job != job)
            throw new PublicApiException(404, "order_unavailable", "This production order is unavailable.");
        var current = Scalar(connection, transaction,
            "select status from studio_gallery_print_work_orders where order_id=$1", id) as string ??
            throw new PublicApiException(404, "order_unavailable", "This production order is unavailable.");
        if (current == status)
            return;
        if (current is "Completed" or "Cancelled" || status == "Queued" ||
            (current is "ReadyForPickup" or "Shipped" && status == "InProduction") ||
            (status == "ReadyForPickup" && order.Delivery?.Method != "Pickup") ||
            (status == "Shipped" && order.Delivery?.Method != "Delivery"))
            throw Conflict("Choose a forward status that matches the order’s pickup or delivery method.");
        var updated = Scalar(connection, transaction, """
            update studio_gallery_print_work_orders w set status=$2,updated_by=$3,updated_at=now()
            from studio_gallery_orders o
            where w.order_id=$1 and o.id=w.order_id and (o.status='Paid' or $2='Cancelled')
            returning true
            """, id, status, actor);
        if (updated is not true)
            throw Conflict("This production order is unavailable or its payment is on hold.");
        transaction.Commit();
    }

    private static void Capture(NpgsqlConnection connection, NpgsqlTransaction transaction, GalleryFrozenOrder order, GalleryAttempt attempt)
    {
        Sql(connection, transaction, """
            insert into studio_gallery_sales(order_id,attempt_id,receipt,amount_minor,currency)
            values($1,$2,$3,$4,$5)
            """, order.Id, attempt.Id, "G-" + order.Id.ToString("N").ToUpperInvariant(), attempt.ExpectedAmountMinor, attempt.Currency);
        foreach (var version in order.Lines.Where(line => line.Fulfillment == Digital).Select(line => line.VersionId).Distinct())
            Sql(connection, transaction, "insert into studio_gallery_download_grants(order_id,version_id) values($1,$2)", order.Id, version);
        if (order.Lines.Any(line => line.Fulfillment == Studio))
            Sql(connection, transaction, "insert into studio_gallery_print_work_orders(order_id,status) values($1,'Queued')", order.Id);
        if (order.Lines.Any(line => line.Fulfillment == Lab))
            Sql(connection, transaction, "insert into studio_gallery_lab_orders(order_id,status) values($1,'Queued')", order.Id);
        Sql(connection, transaction, "insert into studio_gallery_receipt_outbox(order_id) values($1)", order.Id);
        SetStatus(connection, transaction, order.Id, "Paid");
    }

    private static void SetStatus(NpgsqlConnection connection, NpgsqlTransaction transaction, Guid id, string status) =>
        Sql(connection, transaction, "update studio_gallery_orders set status=$2 where id=$1 and status!='Refunded'", id, status);

    private static GalleryOrderView[] Orders(NpgsqlConnection connection, NpgsqlTransaction transaction, Guid publication, Guid client)
    {
        using var query = Command(connection, transaction, """
            select snapshot::text from studio_gallery_orders where publication_id=$1 and client_id=$2
            order by created_at desc,id desc limit 100
            """, publication, client);
        using var rows = query.ExecuteReader();
        var orders = new List<GalleryFrozenOrder>();
        while (rows.Read())
            orders.Add(Deserialize<GalleryFrozenOrder>(rows.GetString(0)));
        rows.Close();
        return orders.Select(order => ViewOrder(connection, transaction, order)).ToArray();
    }

    private static GalleryOrderView ViewOrder(NpgsqlConnection connection, NpgsqlTransaction transaction, GalleryFrozenOrder order)
    {
        using var query = Command(connection, transaction, """
            select o.status,s.receipt,w.status,l.status,l.tracking,o.payment_review,
                (select a.state from studio_gallery_payment_attempts a where a.order_id=o.id order by a.created_at desc,a.id desc limit 1)
            from studio_gallery_orders o left join studio_gallery_sales s on s.order_id=o.id
              left join studio_gallery_print_work_orders w on w.order_id=o.id
              left join studio_gallery_lab_orders l on l.order_id=o.id
            where o.id=$1
            """, order.Id);
        using var row = query.ExecuteReader();
        row.Read();
        var state = row.GetString(0);
        string? Optional(int index) => row.IsDBNull(index) ? null : row.GetString(index);
        var view = new GalleryOrderView(order.Id, state == "Open" ? Optional(6) ?? state : state, order.Price, order.Lines,
            Optional(1), [], Optional(2), Optional(3), Optional(4), row.GetBoolean(5));
        row.Close();
        return view with { Downloads = state == "Paid" ? Grants(connection, transaction, order.Id) : [] };
    }

    private static Guid[] Grants(NpgsqlConnection connection, NpgsqlTransaction transaction, Guid order) =>
        (Guid[])Scalar(connection, transaction, """
            select coalesce(array_agg(g.version_id order by g.version_id),'{}'::uuid[]) from studio_gallery_download_grants g
            join studio_gallery_orders o on o.id=g.order_id where g.order_id=$1 and o.status='Paid'
            """, order)!;

    private static GalleryFrozenOrder ReadOrder(NpgsqlConnection connection, NpgsqlTransaction? transaction, Guid id,
        Guid? publication = null, Guid? client = null, bool locked = false)
    {
        var query = """
            select snapshot::text from studio_gallery_orders
            where id=$1 and ($2::uuid is null or publication_id=$2) and ($3::uuid is null or client_id=$3)
            """;
        var value = Scalar(connection, transaction, query + (locked ? " for update" : ""), id, publication, client) as string;
        return value is null ? throw new PublicApiException(404, "order_unavailable", "This gallery order is unavailable.") :
            Deserialize<GalleryFrozenOrder>(value);
    }

    private static GalleryAttempt? LatestAttempt(NpgsqlConnection connection, NpgsqlTransaction? transaction, Guid order) =>
        ReadAttempt(connection, transaction, "order_id=$1 order by created_at desc,id desc", order);

    private static GalleryAttempt? ReadAttempt(NpgsqlConnection connection, NpgsqlTransaction? transaction, string filter, params object[] parameters)
    {
        using var query = Command(connection, transaction, """
            select id,order_id,provider,mode,reference,amount_minor,currency,state,transaction_reference,checkout_url,refund_requested
            from studio_gallery_payment_attempts where
            """ + " " + filter + " limit 1", parameters);
        using var row = query.ExecuteReader();
        return row.Read() ? new(row.GetGuid(0), row.GetGuid(1), row.GetString(2), row.GetString(3), row.GetString(4),
            row.GetInt64(5), row.GetString(6), row.GetString(7), row.IsDBNull(8) ? null : row.GetString(8),
            row.IsDBNull(9) ? null : row.GetString(9), row.GetBoolean(10)) : null;
    }

    private static GalleryStoreSettings Settings(NpgsqlConnection connection, NpgsqlTransaction? transaction, Guid publication) =>
        Scalar(connection, transaction, "select settings::text from studio_gallery_store_settings where publication_id=$1",
            publication) is string settings ? Deserialize<GalleryStoreSettings>(settings) : Closed;

    private static void RequireJobPublication(NpgsqlConnection connection, NpgsqlTransaction? transaction, Guid job, Guid publication)
    {
        if (!Exists(connection, transaction, """
            select exists(select 1 from studio_workflow_publications p join studio_workflow_submissions s on s.id=p.submission_id
                where p.job_id=$1 and p.id=$2 and s.kind='Finished' and s.status='Approved')
            """, job, publication))
            throw new PublicApiException(404, "gallery_unavailable", "The approved gallery is unavailable.");
    }

    private static Dictionary<Guid, (Guid? Asset, string FileName)> ApprovedPhotos(
        NpgsqlConnection connection, NpgsqlTransaction transaction, Guid publication, Guid job)
    {
        using var query = Command(connection, transaction, """
            select distinct v.id,a.id,v.file_name
            from studio_workflow_publications p join studio_workflow_submissions s on s.id=p.submission_id and s.status='Approved'
            cross join lateral jsonb_array_elements(s.manifest) item
            join studio_asset_versions v on v.id=(item->>'versionId')::uuid and v.job_id=p.job_id
            left join studio_media_assets a on a.job_id=v.job_id and a.asset_key=v.asset_key and a.deleted_at_utc is null
            where p.id=$1 and p.job_id=$2
            """, publication, job);
        using var rows = query.ExecuteReader();
        var photos = new Dictionary<Guid, (Guid?, string)>();
        while (rows.Read()) photos.Add(rows.GetGuid(0), (rows.IsDBNull(1) ? null : rows.GetGuid(1), rows.GetString(2)));
        return photos;
    }

    private static Dictionary<Guid, PosCatalogItem> Catalog(NpgsqlConnection connection, NpgsqlTransaction transaction, Guid[] ids)
    {
        using var query = Command(connection, transaction, """
            select id,code,name,category,unit_price,is_active,sort_order,updated_at_utc,description,estimated_cost,tax_rate,
                options::text,requires_production,work_order_template_id,bundle::text,price_list_key,thumbnail_url,
                tax_category_id,tax_inclusive,discount_eligible from studio_pos_catalog where id=any($1)
            """, ids);
        using var rows = query.ExecuteReader();
        var items = new Dictionary<Guid, PosCatalogItem>();
        while (rows.Read())
        {
            var product = PosCatalogStore.Read(rows);
            items.Add(product.Id, product);
        }
        return items;
    }

    private static Guid? Workspace(NpgsqlConnection connection, NpgsqlTransaction transaction, Guid job) =>
        Scalar(connection, transaction, "select workspace_id from studio_jobs where id=$1", job) as Guid?;

    private static bool Sellable(PosCatalogItem item, GalleryOffer offer, bool labEnabled) =>
        item.IsActive && item.UnitPrice > 0 && item.Bundle is not { Length: > 0 } &&
        (offer.Fulfillment == Digital ? !item.RequiresProduction :
            (offer.Fulfillment == Studio || (offer.Fulfillment == Lab && labEnabled)) &&
            Options(item, "Size").Length > 0 && Options(item, "Finish").Length > 0);

    private static string[] Options(PosCatalogItem item, string name) =>
        item.Options?.FirstOrDefault(option => option.Key.Equals(name, StringComparison.OrdinalIgnoreCase)).Value ?? [];

    private static string Choice(PosCatalogItem item, string name, string? choice) =>
        Options(item, name).FirstOrDefault(value => !string.IsNullOrWhiteSpace(value) && value == choice) ??
            throw new ArgumentException($"Select an offered print {name.ToLowerInvariant()}.");

    private static GalleryDelivery? Delivery(GalleryDelivery? request, bool print)
    {
        if (!print)
            return null;
        var name = request?.ContactName?.Trim();
        var destination = request?.Destination?.Trim();
        var phone = request?.Telephone?.Trim();
        if (request?.Method is not ("Pickup" or "Delivery") || name is not { Length: > 0 and <= 120 } ||
            destination is not { Length: > 0 and <= 500 } || phone?.Length > 50 ||
            (request.Method == "Pickup" && destination is not ("Kings Plaza" or "East Queen Street")))
            throw new ArgumentException("Provide a contact and select a pickup studio or enter the delivery address.");
        return new(request.Method, name, destination, phone);
    }

    private static string Serialize<T>(T value) => JsonSerializer.Serialize(value, Json);
    private static T Deserialize<T>(string value) => JsonSerializer.Deserialize<T>(value, Json)!;
    private static PublicApiException Conflict(string message) => new(409, "gallery_order_conflict", message);
}
