using System.Text.Json;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Pos;
using Aegis.Studio.Web.PublicApi;
using Aegis.Studio.Web.Workflow;

namespace Aegis.Studio.Web.Intake;

internal sealed class SandboxCheckoutWorker(StudioDatabase database, StudioStore studio, StudioPosStore pos,
    IConfiguration configuration, IWebHostEnvironment environment, ILogger<SandboxCheckoutWorker> logger) : BackgroundService
{
    private const int ExchangeLock = 72919351;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (!configuration.GetValue<bool>("PublicSite:MockGallery:Enabled") ||
            !configuration.GetValue<bool>("PublicSite:SandboxCheckoutExchangeEnabled") ||
            !(environment.IsDevelopment() || environment.IsEnvironment("Demo"))) return;

        var checkout = new MockGalleryCheckout(database, studio, pos, configuration, environment);
        checkout.EnsureSchema();
        using (var connection = database.OpenConnection())
            WorkflowStore.Sql(connection, null, """
                create table if not exists studio_sandbox_checkout_results(
                    event_id uuid primary key, publication_id uuid not null, client_id uuid not null,
                    result jsonb not null, recorded_at timestamptz not null default now()
                )
                """);

        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(3));
        do
        {
            try
            {
                using var site = new PublicSiteClient(configuration);
                await Synchronize(checkout, site, stoppingToken);
            }
            catch (Exception error) when (!stoppingToken.IsCancellationRequested)
            {
                logger.LogWarning("Sandbox checkout exchange will retry. ErrorType={ErrorType}", error.GetType().Name);
            }
        } while (await timer.WaitForNextTickAsync(stoppingToken));
    }

    private async Task Synchronize(MockGalleryCheckout checkout, PublicSiteClient site, CancellationToken token)
    {
        using var connection = database.OpenConnection();
        if (WorkflowStore.Scalar(connection, null, "select pg_try_advisory_lock($1)", ExchangeLock) is not true)
            return;
        try
        {
            var batch = await site.Get("/api/v1/sandbox-checkout/events", token);
            bool clean = true;
            foreach (var item in batch.GetProperty("items").EnumerateArray())
            {
                var id = item.GetProperty("id").GetGuid();
                var publication = item.GetProperty("publicationId").GetGuid();
                var client = item.GetProperty("clientId").GetGuid();
                try
                {
                    if (WorkflowStore.Scalar(connection, null, """
                        select result::text from studio_sandbox_checkout_results
                        where event_id=$1 and publication_id=$2 and client_id=$3
                        """, id, publication, client) is not string recorded)
                    {
                        var outcome = Process(checkout, item, publication, client);
                        recorded = JsonSerializer.Serialize(outcome, PublicV1Store.Json);
                        WorkflowStore.Sql(connection, null, """
                            insert into studio_sandbox_checkout_results(event_id,publication_id,client_id,result)
                            values($1,$2,$3,$4::jsonb)
                            """, id, publication, client, recorded);
                    }
                    await site.Post($"/api/v1/sandbox-checkout/events/{id:D}/ack",
                        JsonSerializer.Deserialize<JsonElement>(recorded), token);
                }
                catch (Exception error) when (!token.IsCancellationRequested)
                {
                    clean = false;
                    logger.LogWarning("Sandbox checkout event retained for retry. ErrorType={ErrorType}", error.GetType().Name);
                }
            }
            if (clean) PublicSiteSyncStatus.RecordSuccess(database, configuration, "Sandbox checkout");
        }
        finally
        {
            WorkflowStore.Sql(connection, null, "select pg_advisory_unlock($1)", ExchangeLock);
        }
    }

    internal static object Process(MockGalleryCheckout checkout, JsonElement request, Guid publication, Guid client)
    {
        try
        {
            var payload = request.GetProperty("payload");
            string? kind = request.GetProperty("kind").GetString();
            object? body = kind switch
            {
                "view" => null,
                "cart" => checkout.Start(publication, client,
                    payload.Deserialize<MockGalleryCart>(PublicV1Store.Json) ?? throw new JsonException()),
                "simulation" => checkout.Status(publication, client, request.GetProperty("orderId").GetGuid(),
                    payload.GetProperty("scenario").GetString()),
                "status" => checkout.Status(publication, client, request.GetProperty("orderId").GetGuid(), null),
                _ => throw new PublicApiException(400, "invalid_checkout_event", "Unknown sandbox checkout event.")
            };
            var snapshot = checkout.ExchangeSnapshot(publication, client);
            return new { status = 200, body = body ?? snapshot.View, view = snapshot.View,
                downloads = snapshot.Downloads, observedAt = DateTimeOffset.UtcNow };
        }
        catch (PublicApiException error) when (error.Status is >= 400 and < 500)
        {
            return new { status = error.Status, body = new { message = error.Message } };
        }
        catch (Exception error) when (error is JsonException or KeyNotFoundException or FormatException)
        {
            return new { status = 400, body = new { message = "Invalid sandbox checkout event." } };
        }
    }
}
