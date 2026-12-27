using System.Text.Json;
using Aegis.Studio.Web.Intake;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.PublicApi;
using Aegis.Studio.Web.Workflow;

namespace Aegis.Studio.Web.GalleryCommerce;

internal sealed class GalleryCommerceExchangeWorker(StudioDatabase database, GalleryCommerceStore store,
    IEnumerable<IGalleryPaymentGateway> gateways, IConfiguration configuration, IHostEnvironment environment,
    ILogger<GalleryCommerceExchangeWorker> logger) : BackgroundService
{
    private const int ExchangeLock = 72919352;
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (!GalleryCommerceEndpoints.Enabled(configuration, environment) ||
            !configuration.GetValue<bool>("PublicSite:SandboxCommerceExchangeEnabled")) return;

        EnsureSchema();

        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(3));
        do
        {
            try
            {
                using var site = new PublicSiteClient(configuration);
                await Synchronize(site, stoppingToken);
            }
            catch (Exception error) when (!stoppingToken.IsCancellationRequested)
            {
                logger.LogWarning("Sandbox gallery commerce exchange will retry. ErrorType={ErrorType}", error.GetType().Name);
            }
        } while (await timer.WaitForNextTickAsync(stoppingToken));
    }

    internal void EnsureSchema()
    {
        using (var connection = database.OpenConnection())
        {
            var dedicated = configuration["GalleryCommerce:SandboxDatabase"];
            if (string.IsNullOrWhiteSpace(dedicated) || !string.Equals(connection.Database, dedicated, StringComparison.Ordinal))
                throw new InvalidOperationException("Gallery sandbox commerce requires a dedicated database.");
            WorkflowStore.Sql(connection, null, """
                create table if not exists studio_sandbox_commerce_results(
                    event_id uuid primary key, publication_id uuid not null, client_id uuid not null,
                    result jsonb not null, recorded_at timestamptz not null default now()
                );
                create table if not exists studio_sandbox_commerce_verification(
                    attempt_id uuid primary key, checked_at timestamptz not null
                );
                """);
        }

    }

    internal async Task Synchronize(PublicSiteClient site, CancellationToken token)
    {
        using var connection = database.OpenConnection();
        if (WorkflowStore.Scalar(connection, null, "select pg_try_advisory_lock($1)", ExchangeLock) is not true)
            return;
        try
        {
            var batch = await site.Get("/api/v1/sandbox-commerce/events", token);
            bool clean = true;
            foreach (var item in batch.GetProperty("items").EnumerateArray())
            {
                var id = item.GetProperty("id").GetGuid();
                var publication = item.GetProperty("publicationId").GetGuid();
                var client = item.GetProperty("clientId").GetGuid();
                try
                {
                    if (WorkflowStore.Scalar(connection, null, """
                        select result::text from studio_sandbox_commerce_results
                        where event_id=$1 and publication_id=$2 and client_id=$3
                        """, id, publication, client) is not string recorded)
                    {
                        ExchangeResult result = await Process(item, publication, client, token);
                        recorded = JsonSerializer.Serialize(result, Json);
                        WorkflowStore.Sql(connection, null, """
                            insert into studio_sandbox_commerce_results(event_id,publication_id,client_id,result)
                            values($1,$2,$3,$4::jsonb)
                            """, id, publication, client, recorded);
                    }
                    await site.Post($"/api/v1/sandbox-commerce/events/{id:D}/ack",
                        JsonSerializer.Deserialize<JsonElement>(recorded), token);
                }
                catch (Exception error) when (!token.IsCancellationRequested)
                {
                    clean = false;
                    logger.LogWarning("Sandbox commerce event retained for retry. ErrorType={ErrorType}", error.GetType().Name);
                }
            }

            await VerifySandboxPayments(connection, token);
            if (clean) PublicSiteSyncStatus.RecordSuccess(database, configuration, "Sandbox gallery commerce");
        }
        finally
        {
            WorkflowStore.Sql(connection, null, "select pg_advisory_unlock($1)", ExchangeLock);
        }
    }

    private async Task<ExchangeResult> Process(JsonElement request, Guid publication, Guid client, CancellationToken token)
    {
        try
        {
            if (configuration.GetValue<Guid?>("PublicSite:MockGallery:PublicationId") == publication)
                throw new PublicApiException(404, "gallery_unavailable", "Gallery commerce is unavailable.");
            var payload = request.GetProperty("payload");
            var labEnabled = configuration.GetValue<bool>("GalleryCommerce:TestLabEnabled");
            object body = request.GetProperty("kind").GetString() switch
            {
                "view" => store.View(publication, client, true, labEnabled),
                "cart" => store.Create(publication, client, payload.Deserialize<GalleryCart>(Json) ?? throw new JsonException(), labEnabled),
                "order" => store.Order(publication, client, OrderId(payload)),
                "payment" => await GalleryCommerceEndpoints.StartCustomerPayment(store, publication, client, OrderId(payload), configuration, gateways, token),
                "reconcile" => await GalleryCommerceEndpoints.ReconcileCustomerPayment(store, publication, client, OrderId(payload), gateways, token),
                "downloads" => await Downloads(publication, client, payload, token),
                _ => throw new PublicApiException(400, "invalid_exchange_request", "Unknown gallery exchange operation.")
            };
            return new(200, body, DateTimeOffset.UtcNow);
        }
        catch (PublicApiException error) when (error.Status is >= 400 and < 500)
        {
            return new(error.Status, new { message = error.Message }, DateTimeOffset.UtcNow);
        }
        catch (Exception error) when (error is JsonException or KeyNotFoundException or FormatException or ArgumentException)
        {
            return new(400, new { message = "Invalid gallery checkout request." }, DateTimeOffset.UtcNow);
        }
        catch (GalleryPaymentUnavailableException)
        {
            return new(503, new { message = "The sandbox payment service is temporarily unavailable." }, DateTimeOffset.UtcNow);
        }
    }

    private async Task<object> Downloads(Guid publication, Guid client, JsonElement payload, CancellationToken token)
    {
        Guid order = OrderId(payload);
        Guid? version = payload.TryGetProperty("version", out var requested) && requested.ValueKind != JsonValueKind.Null
            ? requested.GetGuid() : null;
        // Check the linked customer's order before contacting the provider.
        _ = store.LatestAttempt(publication, client, order);
        var paid = store.PaidAttempt(order);
        if (paid is not { Mode: WiPayGalleryGateway.Sandbox, TransactionReference: not null } ||
            await GalleryCommerceEndpoints.Reconcile(store, paid, gateways, token) != GalleryPaymentState.Captured)
            throw new PublicApiException(403, "payment_required", "A current verified sandbox payment is required.");
        var versions = store.Downloads(publication, client, order, version);
        return new { versions, authorizedUntil = DateTimeOffset.UtcNow.AddSeconds(25) };
    }

    private async Task VerifySandboxPayments(Npgsql.NpgsqlConnection connection, CancellationToken token)
    {
        var work = new List<(Guid Id, string Provider, string Reference)>();
        using (var command = WorkflowStore.Command(connection, null, """
            select a.id,a.provider,a.reference from studio_gallery_payment_attempts a
            left join studio_sandbox_commerce_verification v on v.attempt_id=a.id
            where a.mode='sandbox' and a.transaction_reference is not null
                and a.state in ('Pending','Paid','Captured','RefundPending','Restricted')
                and (v.checked_at is null or v.checked_at <
                    now() - case when a.state in ('Paid','Captured') then interval '10 minutes' else interval '30 seconds' end)
            order by v.checked_at nulls first,a.id limit 12
            """))
        using (var reader = command.ExecuteReader())
            while (reader.Read()) work.Add((reader.GetGuid(0), reader.GetString(1), reader.GetString(2)));

        foreach (var item in work)
        {
            try
            {
                if (store.FindAttempt(item.Provider, WiPayGalleryGateway.Sandbox, item.Reference) is { } attempt)
                    await GalleryCommerceEndpoints.Reconcile(store, attempt, gateways, token);
            }
            catch (Exception error) when (!token.IsCancellationRequested)
            {
                logger.LogWarning("Sandbox payment verification will retry. ErrorType={ErrorType}", error.GetType().Name);
            }
            WorkflowStore.Sql(connection, null, """
                insert into studio_sandbox_commerce_verification values($1,now())
                on conflict(attempt_id) do update set checked_at=now()
                """, item.Id);
        }
    }

    private static Guid OrderId(JsonElement payload) => payload.GetProperty("orderId").GetGuid();

    private sealed record ExchangeResult(int Status, object Body, DateTimeOffset ObservedAt);
}
