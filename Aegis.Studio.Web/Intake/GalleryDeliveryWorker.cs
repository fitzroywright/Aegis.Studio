using Aegis.Studio.Web.Finance;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.PublicApi;
using Aegis.Studio.Web.Workflow;
using Npgsql;

namespace Aegis.Studio.Web.Intake;

internal sealed class GalleryDeliveryWorker(StudioDatabase database, IConfiguration configuration,
    ILogger<GalleryDeliveryWorker> logger) : BackgroundService
{
    private const int PublicationLock = 72919350;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (!configuration.GetValue<bool>("PublicSite:FinalDeliveryExchangeEnabled")) return;
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(10));
        do
        {
            try
            {
                using var site = new PublicSiteClient(configuration);
                await Synchronize(site, stoppingToken);
            }
            catch (Exception error) when (!stoppingToken.IsCancellationRequested)
            {
                logger.LogWarning("Final-delivery grants will retry. ErrorType={ErrorType}", error.GetType().Name);
            }
        } while (await timer.WaitForNextTickAsync(stoppingToken));
    }

    internal async Task Synchronize(PublicSiteClient site, CancellationToken token)
    {
        string source = PublicSiteSyncStatus.Source(configuration)!;
        using var connection = database.OpenConnection();
        if (WorkflowStore.Scalar(connection, null, "select pg_try_advisory_lock($1)", PublicationLock) is not true)
            return;
        try
        {
            var galleries = new List<(Guid Publication, Guid Client)>();
            using (var command = WorkflowStore.Command(connection, null, """
                select e.publication_id,e.client_id
                from studio_gallery_exports e
                join studio_workflow_publications p on p.id=e.publication_id
                left join studio_gallery_delivery_sync d on d.source=$1 and d.publication_id=e.publication_id
                where e.client_id is not null and p.provider<>'DemoSynthetic'
                    and ((e.state='Published' and (d.checked_at is null or d.checked_at<now()-interval '45 seconds'))
                         or (e.state<>'Published' and d.authorized))
                order by (e.state<>'Published') desc,d.checked_at nulls first,e.publication_id
                limit 50
                """, source))
            using (var reader = command.ExecuteReader())
                while (reader.Read())
                    galleries.Add((reader.GetGuid(0), reader.GetGuid(1)));

            bool clean = true;
            foreach (var (publication, client) in galleries)
            {
                try
                {
                    var versions = AuthorizedVersions(connection, publication, client);
                    long generation = (long)WorkflowStore.Scalar(connection, null, "select nextval('studio_gallery_delivery_grant_generation')")!;
                    var grant = new { clientId = client, generation, expiresAt = DateTimeOffset.UtcNow.AddSeconds(105), versionIds = versions };
                    var result = await site.PutJson($"/api/v1/galleries/{publication:D}/delivery-grant", grant,
                        $"{publication:D}:{generation}", token);
                    bool applied = result.GetProperty("applied").GetBoolean();
                    clean &= applied;
                    if (applied)
                        WorkflowStore.Sql(connection, null, """
                            insert into studio_gallery_delivery_sync values($1,$2,$3,now())
                            on conflict(source,publication_id) do update set authorized=excluded.authorized,checked_at=excluded.checked_at
                            """, source, publication, versions.Count > 0);
                }
                catch (Exception error) when (!token.IsCancellationRequested)
                {
                    clean = false;
                    logger.LogWarning("Final-delivery grant will retry. ErrorType={ErrorType}", error.GetType().Name);
                }
            }

            if (clean && galleries.Count > 0)
                PublicSiteSyncStatus.RecordSuccess(database, configuration, "Final-delivery grants");
        }
        finally
        {
            WorkflowStore.Sql(connection, null, "select pg_advisory_unlock($1)", PublicationLock);
        }
    }

    private IReadOnlyList<Guid> AuthorizedVersions(NpgsqlConnection connection, Guid publication, Guid client)
    {
        if (!configuration.GetValue<bool>("PublicSite:CustomerDownloadsEnabled")) return [];
        using var transaction = connection.BeginTransaction(System.Data.IsolationLevel.RepeatableRead);
        Guid job;
        try
        {
            job = PublicV1Store.PublishedReferenceJob(connection, transaction, publication, client);
        }
        catch (PublicApiException error) when (error.Status == 404)
        {
            return [];
        }

        if (!FinanceReleaseStore.Decision(connection, transaction, job).Authorized) return [];

        using var command = WorkflowStore.Command(connection, transaction, """
            select distinct v.id
            from studio_workflow_publications p join studio_workflow_submissions s on s.id=p.submission_id
            cross join lateral jsonb_array_elements(s.manifest) item
            join studio_asset_versions v on v.id=(item->>'versionId')::uuid and v.job_id=$2
            where p.id=$1 order by v.id
            """, publication, job);
        using var reader = command.ExecuteReader();
        var versions = new List<Guid>();
        while (reader.Read())
            versions.Add(reader.GetGuid(0));
        return versions;
    }
}
