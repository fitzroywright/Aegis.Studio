using System.Text.Json;
using Aegis.Studio.Web.Intake;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using static Aegis.Studio.Web.Production.CommercialTemplateStore;

namespace Aegis.Studio.Web.FrontDesk;

internal sealed record WebsiteQuotationDecision(Guid Id, Guid SeriesId, Guid QuoteId, int Revision,
    long EditVersion, string GrantHash, string Decision);

internal sealed record QuotationPublication(QuotationDocument Quote, string? GrantHash, DateTimeOffset? ExpiresAt);

public sealed partial class StudioQuoteStore
{
    internal IReadOnlyList<QuotationPublication> QuotationPublications(string source)
    {
        using var connection = db.OpenConnection();
        using var command = Command(connection, null, """
            select q.commercial_document::text,
                case when q.public_token_expires_at>now() then q.public_token_hash end,
                case when q.public_token_expires_at>now() then q.public_token_expires_at end
            from studio_client_quotes q
            left join studio_quotation_publication_sync s on s.source=$1 and s.series_id=q.series_id
            where q.is_current and q.commercial_document is not null and
                ((q.public_token_hash is not null and q.public_token_expires_at>now()
                    and (s.quote_id is distinct from q.id or s.edit_version is distinct from q.edit_version
                         or s.published_at<now()-interval '60 seconds'))
                 or (s.active and (s.quote_id<>q.id or s.edit_version<q.edit_version)))
            order by (q.public_token_expires_at is null) desc, s.published_at nulls first, q.id
            limit 40
            """, source);
        using var reader = command.ExecuteReader();
        var result = new List<QuotationPublication>();
        while (reader.Read())
        {
            var document = Deserialize(reader.GetString(0));
            bool active = !reader.IsDBNull(1)
                && document.Status is QuotationStatus.AwaitingAcceptance or QuotationStatus.Accepted or QuotationStatus.Declined;
            result.Add(new(document, active ? Convert.ToHexString(reader.GetFieldValue<byte[]>(1)).ToLowerInvariant() : null,
                active ? reader.GetFieldValue<DateTimeOffset>(2) : null));
        }
        return result;
    }

    internal void ConfirmQuotationPublication(string source, QuotationPublication publication)
    {
        var quote = publication.Quote;
        using var connection = db.OpenConnection();
        using var transaction = connection.BeginTransaction();
        var current = ReadCommercial(connection, transaction, quote.Id, locked: true);
        Execute(connection, transaction, """
            insert into studio_quotation_publication_sync
                (source,series_id,quote_id,revision,edit_version,published_at,active)
            values ($1,$2,$3,$4,$5,now(),$6)
            on conflict(source,series_id) do update set
                quote_id=excluded.quote_id,revision=excluded.revision,edit_version=excluded.edit_version,
                published_at=excluded.published_at,active=excluded.active
            where (studio_quotation_publication_sync.revision, studio_quotation_publication_sync.edit_version)
                <= (excluded.revision, excluded.edit_version)
            """, source, quote.SeriesId, quote.Id, quote.Revision, quote.EditVersion, publication.GrantHash is not null);
        if (current is { Current: true } && current.EditVersion == quote.EditVersion)
        {
            Execute(connection, transaction, """
                update studio_outbound_email e
                set status=case when d.quotation_id=$2 and d.publication_edit_version=$3 and $4 then 'Pending' else 'Cancelled' end
                from studio_quotation_deliveries d join studio_client_quotes q on q.id=d.quotation_id
                where e.id=d.delivery_id and q.series_id=$1 and e.status='WaitingForQuotationPublication'
                """, quote.SeriesId, quote.Id, quote.EditVersion,
                publication.GrantHash is not null && publication.ExpiresAt > DateTimeOffset.UtcNow &&
                quote.Status == QuotationStatus.AwaitingAcceptance);
        }
        transaction.Commit();
    }
}

internal sealed class QuotationExchangeWorker(StudioDatabase database, IConfiguration configuration,
    IWebHostEnvironment environment, ILogger<QuotationExchangeWorker> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (!configuration.GetValue<bool>("PublicSite:QuotationExchangeEnabled")) return;
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(8));
        do
        {
            try
            {
                using var site = new PublicSiteClient(configuration);
                await Synchronize(site, stoppingToken);
            }
            catch (Exception error) when (!stoppingToken.IsCancellationRequested)
            {
                logger.LogWarning("Website quotation exchange will retry. ErrorType={ErrorType}", error.GetType().Name);
            }
        } while (await timer.WaitForNextTickAsync(stoppingToken));
    }

    internal async Task Synchronize(PublicSiteClient site, CancellationToken cancellationToken)
    {
        var store = new StudioQuoteStore(database);
        string source = PublicSiteSyncStatus.Source(configuration)!;
        bool clean = true;
        var events = await site.Get("/api/v1/quotation-decisions", cancellationToken);
        foreach (var item in events.GetProperty("items").EnumerateArray())
        {
            try
            {
                var incoming = item.Deserialize<WebsiteQuotationDecision>(new JsonSerializerOptions(JsonSerializerDefaults.Web))
                    ?? throw new JsonException();
                object result;
                try
                {
                    var quote = store.ApplyWebsiteDecision(incoming);
                    result = new { outcome = "applied", view = QuotationEndpoints.PublicView(quote) };
                }
                catch (Exception error) when (error is ArgumentException or InvalidOperationException or KeyNotFoundException)
                {
                    result = new { outcome = "rejected" };
                }
                await site.Post($"/api/v1/quotation-decisions/{incoming.Id:D}/ack", result, cancellationToken);
            }
            catch (Exception error) when (!cancellationToken.IsCancellationRequested)
            {
                clean = false;
                logger.LogWarning("Website quotation decision retained for retry. ErrorType={ErrorType}", error.GetType().Name);
            }
        }

        var observedAt = DateTimeOffset.UtcNow;
        foreach (var publication in store.QuotationPublications(source))
        {
            try
            {
                var quote = publication.Quote;
                var snapshot = new
                {
                    quoteId = quote.Id,
                    quote.Revision,
                    quote.EditVersion,
                    publication.GrantHash,
                    publication.ExpiresAt,
                    observedAt,
                    view = publication.GrantHash is null ? null : QuotationEndpoints.PublicView(quote),
                    pdf = publication.GrantHash is null ? null : QuotationPdf.Render(quote, environment.WebRootPath)
                };
                var result = await site.PutJson($"/api/v1/quotation-publications/{quote.SeriesId:D}", snapshot,
                    $"{quote.Id:D}:{quote.EditVersion}", cancellationToken);
                if (result.GetProperty("applied").GetBoolean())
                    store.ConfirmQuotationPublication(source, publication);
                else
                    clean = false;
            }
            catch (Exception error) when (!cancellationToken.IsCancellationRequested)
            {
                clean = false;
                logger.LogWarning("Website quotation publication retained for retry. ErrorType={ErrorType}", error.GetType().Name);
            }
        }
        if (clean)
            PublicSiteSyncStatus.RecordSuccess(database, configuration, "Quotations and customer decisions");
    }
}
