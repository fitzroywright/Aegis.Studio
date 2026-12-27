using System.Text.Json;
using Aegis.Studio.Web.Finance;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Workflow;
using Npgsql;

namespace Aegis.Studio.Web.PublicApi;


public sealed class PublicV1Store(StudioDatabase database)
{
    public static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    public void EnsureSchema()
    {
        using var c = database.OpenConnection();
        WorkflowStore.Sql(c, null, """
            create table if not exists studio_public_v1_bookings(
              client_key text not null,idempotency_key text not null,fingerprint text not null,booking_id uuid not null unique references studio_frontdesk_requests(id),
              receipt jsonb not null,primary key(client_key,idempotency_key));
            create table if not exists studio_public_v1_selections(
              publication_id uuid not null references studio_workflow_publications(id),version_id uuid not null references studio_asset_versions(id),
              selected boolean not null,updated_at_utc timestamptz not null default now(),primary key(publication_id,version_id));
            create table if not exists studio_public_v1_selection_submissions(
              id uuid primary key,publication_id uuid not null references studio_workflow_publications(id),idempotency_key text not null,response jsonb not null,
              unique(publication_id,idempotency_key));
            """);
    }
    public static Guid Publication(NpgsqlConnection c, NpgsqlTransaction? tx, Guid job)
    {
        object? id = WorkflowStore.Scalar(c, tx, """
            select p.id from studio_workflow_publications p join studio_workflow_submissions s on s.id=p.submission_id join studio_jobs j on j.id=p.job_id
            where p.job_id=$1 and s.kind='Finished' and s.status='Approved' and j.status in ('Ready for Delivery','Delivered','Completed')
            order by p.created_at_utc desc,p.id desc limit 1
            """, job);
        return id is Guid value ? value : throw new PublicApiException(404, "gallery_unavailable", "No approved published gallery is available.");
    }
    public static bool ContainsVersion(NpgsqlConnection c, NpgsqlTransaction? tx, Guid publication, Guid job, Guid version)
        => WorkflowStore.Exists(c, tx, """
            select exists(select 1 from studio_workflow_publications p join studio_workflow_submissions s on s.id=p.submission_id
              join studio_asset_versions v on v.job_id=p.job_id and v.id=$3
              where p.id=$1 and p.job_id=$2 and exists(select 1 from jsonb_array_elements(s.manifest) x where (x->>'versionId')::uuid=v.id))
            """, publication, job, version);
    internal static Guid PublishedReferenceJob(NpgsqlConnection connection, NpgsqlTransaction? transaction, Guid publication, Guid client)
    {
        var publishedJob = WorkflowStore.Scalar(connection, transaction, """
            select j.id from studio_gallery_exports e
            join studio_workflow_publications p on p.id=e.publication_id and p.job_id=e.job_id
            join studio_jobs j on j.id=p.job_id and j.client_id=e.client_id
            where e.publication_id=$1 and e.client_id=$2 and e.state='Published'
            for share of j
            """, publication, client);

        if (publishedJob is not Guid job || Publication(connection, transaction, job) != publication)
            throw new PublicApiException(404, "gallery_unavailable", "The published photograph is unavailable.");
        return job;
    }
}
