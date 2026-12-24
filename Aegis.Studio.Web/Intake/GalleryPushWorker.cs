using System.Text.Json;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Workflow;
using Common.Storage;
using Npgsql;
namespace Aegis.Studio.Web.Intake;

// Publishes pinned, approved versions after the workflow transaction commits.
public sealed class GalleryPushWorker(StudioDatabase database,IFileStorage storage,IConfiguration configuration,ILogger<GalleryPushWorker> logger):BackgroundService
{
    public static bool CanPublish(StudioDatabase database,Guid publication)
    {
        using var c=database.OpenConnection();
        return ReadReviewablePublication(c,null,publication) is not null;
    }

    private static string? ReadReviewablePublication(NpgsqlConnection c,NpgsqlTransaction? tx,Guid publication) =>
        WorkflowStore.Scalar(c,tx,"""
          select e.state from studio_gallery_exports e
          join studio_workflow_publications p on p.id=e.publication_id and p.job_id=e.job_id
          join studio_workflow_submissions s on s.id=p.submission_id
          join studio_jobs j on j.id=p.job_id and j.client_id=e.client_id
          where e.publication_id=$1 and e.state in ('PendingReview','Published') and s.kind='Finished' and s.status='Approved'
          and j.status in ('Ready for Delivery','Delivered','Completed')
          and not exists(select 1 from studio_workflow_submissions newer
            where newer.job_id=j.id and newer.kind='Finished' and newer.revision>s.revision)
          for update of e for share of j,s
          """,publication) as string;

    internal static async Task<bool> PublishReviewed(StudioDatabase database,PublicSiteClient site,Guid publication,string actor,CancellationToken ct)
    {
        using var c=database.OpenConnection();
        using var tx=c.BeginTransaction();
        string? prior=ReadReviewablePublication(c,tx,publication);
        if(prior is null)return false;
        var job = (Guid)WorkflowStore.Scalar(c,tx,"select job_id from studio_gallery_exports where publication_id=$1",publication)!;
        Aegis.Studio.Web.Production.CommercialTemplateStore.GuardPublication(c,tx,job);
        DateTimeOffset? publishedAt;
        try
        {
            var result=await site.PostJson($"/api/v1/galleries/{publication:D}/publish",new{},ct);
            publishedAt=result.TryGetProperty("publishedAtUtc",out var date) && date.ValueKind==JsonValueKind.String
                && date.TryGetDateTimeOffset(out var timestamp) ? timestamp : null;
        }
        catch(Exception ex) when (ex is HttpRequestException || ex is OperationCanceledException && !ct.IsCancellationRequested)
        {
            WorkflowStore.Sql(c,tx,"update studio_gallery_exports set last_error='PublicationFailed',updated_at_utc=now() where publication_id=$1 and state='PendingReview'",publication);
            tx.Commit();
            throw;
        }
        using var publish=WorkflowStore.Command(c,tx,"""
            update studio_gallery_exports set state='Published',last_error=null,updated_at_utc=now(),
                published_at_utc=coalesce(published_at_utc,$2::timestamptz,now())
            where publication_id=$1 and state='PendingReview'
            """,publication,(object?)publishedAt??DBNull.Value);
        if(publish.ExecuteNonQuery()>0)
        {
            WorkflowStore.Sql(c,tx,"""
                insert into studio_operational_audit(id,job_id,action,user_name,detail,created_at_utc)
                select $2,job_id,'ClientGallery:publish',$3,publication_id::text,now() from studio_gallery_exports where publication_id=$1
                """,publication,Guid.NewGuid(),actor);
        }
        WorkflowStore.Sql(c,tx,"""
            update studio_website_gallery_access_requests r
            set resolution_status='Published',reviewed_by=$2,reviewed_at_utc=now()
            from studio_gallery_exports e
            where e.publication_id=$1 and r.gallery_id=e.publication_id and r.client_id=e.client_id and r.resolution_status<>'Published'
            """,publication,actor);
        WorkflowStore.Sql(c,tx,"""
            update studio_conversations set is_closed=true where id in (
              select conversation_id from studio_gallery_exports where publication_id=$1
              union
              select conversation_id from studio_website_gallery_access_requests where gallery_id=$1 and resolution_status='Published')
            """,publication);
        tx.Commit();
        return true;
    }
    internal static async Task<bool> Withdraw(StudioDatabase database, PublicSiteClient site, Guid publication,
        Guid client, Guid operation, string actor, string reason, CancellationToken ct)
    {
        using var connection = database.OpenConnection();
        using var transaction = connection.BeginTransaction();
        var state = WorkflowStore.Scalar(connection,transaction,"""
            select e.state from studio_gallery_exports e
            join studio_jobs j on j.id=e.job_id and j.client_id=e.client_id
            where e.publication_id=$1 and e.client_id=$2
            for update of e for share of j
            """,publication,client) as string;
        if (state == "Revoked") return true;
        if (state is not ("Published" or "PendingReview")) return false;

        WorkflowStore.Sql(connection,transaction,"""
            insert into studio_operational_audit(id,job_id,action,user_name,detail,created_at_utc)
            select $2,job_id,'ClientGallery:withdraw',$3,publication_id::text || ': ' || $4,now()
            from studio_gallery_exports where publication_id=$1
            """,publication,operation,actor,reason);
        await site.Post($"/api/v1/galleries/{publication:D}/revoke",new { clientId=client },ct);
        WorkflowStore.Sql(connection,transaction,"""
            update studio_gallery_exports set state='Revoked',last_error=null,updated_at_utc=now() where publication_id=$1
            """,publication);
        transaction.Commit();
        return true;
    }

    protected override async Task ExecuteAsync(CancellationToken ct)
    {
        if(!configuration.GetValue<bool>("PublicSite:GalleryPushEnabled"))return;
        while(!ct.IsCancellationRequested)
        {
            try
            {
                using var site=new PublicSiteClient(configuration);
                await Synchronize(site,ct);
            }
            catch(OperationCanceledException)when(ct.IsCancellationRequested){break;}
            catch(Exception ex){logger.LogError("Public gallery synchronization failed. ErrorType={ErrorType}",ex.GetType().Name);}
            try{await Task.Delay(TimeSpan.FromSeconds(60),ct);}catch(OperationCanceledException)when(ct.IsCancellationRequested){break;}
        }
    }
    public async Task Synchronize(PublicSiteClient site,CancellationToken ct, Guid[]? publications = null)
    {
        using var c=database.OpenConnection();
        if(publications is not null)WorkflowStore.Sql(c,null,"select pg_advisory_lock(72919349)");
        if(publications is not null || (bool)WorkflowStore.Scalar(c,null,"select pg_try_advisory_lock(72919349)")!)try
        {
            var work=new List<(Guid Id,Guid Job,Guid Client,Guid Workspace,string ClientName,string ClientEmail,string Title,string Manifest,string? SessionDate)>();
            using(var q=WorkflowStore.Command(c,null,"""
              select p.id,p.job_id,j.client_id,j.workspace_id,coalesce(c.display_name,j.client_name),coalesce(c.email,''),j.title,s.manifest::text,to_char(j.event_date,'YYYY-MM-DD') from studio_workflow_publications p
              join studio_workflow_submissions s on s.id=p.submission_id join studio_jobs j on j.id=p.job_id
              left join studio_clients c on c.id=j.client_id
              left join studio_gallery_exports e on e.publication_id=p.id
              where s.kind='Finished' and s.status='Approved' and j.client_id is not null and j.status in ('Ready for Delivery','Delivered','Completed')
              and not exists(select 1 from studio_workflow_submissions newer
                where newer.job_id=j.id and newer.kind='Finished' and newer.revision>s.revision)
              and (($1::uuid[] is null and p.provider<>'DemoSynthetic') or p.id=any($1))
              and coalesce(e.state,'Pending') not in ('Published','Revoked','PendingReview') order by coalesce(e.updated_at_utc,p.created_at_utc),p.id limit 10
              """,(object?)publications??DBNull.Value))using(var r=q.ExecuteReader())while(r.Read())work.Add((r.GetGuid(0),r.GetGuid(1),r.GetGuid(2),r.GetGuid(3),r.GetString(4),r.GetString(5),r.GetString(6),r.GetString(7),r.IsDBNull(8)?null:r.GetString(8)));
            foreach(var p in work)
            {
                try
                {
                    var media=new List<(Guid Version,string Name,string Path,string Type,string? Collection)>();
                    using(var q=WorkflowStore.Command(c,null,"select v.id,v.file_name,v.stored_path,v.content_type,nullif(col.collection_name,'Unclassified') from jsonb_array_elements($2::jsonb) x join studio_asset_versions v on v.id=(x->>'versionId')::uuid and v.job_id=$1 left join studio_job_asset_collections col on col.job_id=v.job_id and col.asset_key=v.asset_key",p.Job,p.Manifest))using(var r=q.ExecuteReader())while(r.Read())media.Add((r.GetGuid(0),r.GetString(1),r.GetString(2),r.GetString(3),r.IsDBNull(4)?null:r.GetString(4)));
                    if(media.Count==0||media.Count!=JsonSerializer.Deserialize<JsonElement>(p.Manifest).GetArrayLength())throw new InvalidOperationException("Pinned media unavailable.");
                    var staged=await site.PostJson("/api/v1/galleries",new{id=p.Id,clientId=p.Client.ToString("D"),title=p.Title,clientName=p.ClientName,sessionDate=p.SessionDate,finalDeliveryAvailable=true,items=media.Select(m=>new{versionId=m.Version,fileName=m.Name,collection=m.Collection}).ToArray()},ct);
                    var stored=staged.TryGetProperty("storedVersionIds",out var versions)?versions.EnumerateArray().Select(x=>x.GetGuid()).ToHashSet():new HashSet<Guid>();
                    int transferred=media.Count(m=>stored.Contains(m.Version));
                    WorkflowStore.Sql(c,null,"""
                      insert into studio_gallery_exports(publication_id,state,job_id,client_id,transferred_photo_count)
                      values($1,'Pending',$2,$3,$4) on conflict(publication_id) do update
                      set state='Pending',last_error=null,transferred_photo_count=excluded.transferred_photo_count
                      """,p.Id,p.Job,p.Client,transferred);
                    foreach(var m in media.Where(m=>!stored.Contains(m.Version)))
                    {
                        await using var file=await storage.OpenReadAsync("VersionStore/"+m.Path,ct);
                        await site.PutFile($"/api/v1/galleries/{p.Id:D}/media/{m.Version:D}",file,m.Type,ct);
                        WorkflowStore.Sql(c,null,"update studio_gallery_exports set transferred_photo_count=$2 where publication_id=$1",
                            p.Id,++transferred);
                    }
                    // The review conversation and export state commit together. A retry reuses the conversation.
                    using var tx=c.BeginTransaction();
                    Guid conversation=WorkflowStore.Scalar(c,tx,"select coalesce((select conversation_id from studio_gallery_exports where publication_id=$1),(select conversation_id from studio_messages where external_message_id=$2))",p.Id,"gallery-publication:"+p.Id) is Guid existing?existing:Guid.NewGuid();
                    WorkflowStore.Sql(c,tx,"""
                      insert into studio_conversations(id,workspace_id,subject,contact_name,contact_address,channel,is_closed,created_at_utc,client_id)
                      values($1,$2,$3,$4,$5,'Website Gallery',false,now(),$6) on conflict(id) do update set client_id=excluded.client_id
                      """,conversation,p.Workspace,"Gallery update ready to publish — "+p.Title,p.ClientName,p.ClientEmail,p.Client);
                    WorkflowStore.Sql(c,tx,"insert into studio_messages(id,conversation_id,author_display_name,visibility,body,created_at_utc,external_message_id) values($1,$2,'Studio','Internal',$3,now(),$4) on conflict do nothing",
                        Guid.NewGuid(),conversation,$"Approved photos from {p.Title} are staged for the client’s Public Site gallery. Review and publish from Front Desk.", "gallery-publication:"+p.Id);
                    WorkflowStore.Sql(c,tx,"insert into studio_gallery_exports(publication_id,state,last_error,updated_at_utc,conversation_id,job_id,client_id) values($1,'PendingReview',null,now(),$2,$3,$4) on conflict(publication_id) do update set state='PendingReview',last_error=null,updated_at_utc=now(),conversation_id=$2,job_id=$3,client_id=$4",
                        p.Id,conversation,p.Job,p.Client);
                    tx.Commit();
                    logger.LogInformation("Public gallery staged for Front Desk review. PublicationId={PublicationId} JobId={JobId} ConversationId={ConversationId}",p.Id,p.Job,conversation);
                }
                catch(Exception ex)when(ex is not OperationCanceledException||!ct.IsCancellationRequested)
                {WorkflowStore.Sql(c,null,"insert into studio_gallery_exports(publication_id,state,last_error,updated_at_utc,job_id,client_id) values($1,'Failed',$2,now(),$3,$4) on conflict(publication_id) do update set state='Failed',last_error=$2,updated_at_utc=now()",p.Id,ex.GetType().Name,p.Job,p.Client);logger.LogWarning("Public gallery export retained for retry. PublicationId={PublicationId} ErrorType={ErrorType}",p.Id,ex.GetType().Name);}
            }
            if(publications is not null)return;
            var revoked=new List<Guid>();using(var q=WorkflowStore.Command(c,null,"select e.publication_id from studio_gallery_exports e join studio_workflow_publications p on p.id=e.publication_id join studio_workflow_submissions s on s.id=p.submission_id join studio_jobs j on j.id=p.job_id where e.state in ('Published','PendingReview') and (s.status<>'Approved' or j.status not in ('Ready for Delivery','Delivered','Completed') or j.client_id is distinct from e.client_id or exists(select 1 from studio_workflow_submissions newer where newer.job_id=j.id and newer.kind='Finished' and newer.revision>s.revision))"))using(var r=q.ExecuteReader())while(r.Read())revoked.Add(r.GetGuid(0));
            foreach(var id in revoked)
            {
                try
                {
                    await site.Post($"/api/v1/galleries/{id:D}/revoke",new{},ct);
                    WorkflowStore.Sql(c,null,"update studio_gallery_exports set state='Revoked',last_error=null,updated_at_utc=now() where publication_id=$1",id);
                }
                catch(Exception ex)when(ex is not OperationCanceledException||!ct.IsCancellationRequested)
                {
                    WorkflowStore.Sql(c,null,"update studio_gallery_exports set last_error=$2,updated_at_utc=now() where publication_id=$1",id,ex.GetType().Name);
                    logger.LogWarning("Public gallery revocation retained for retry. PublicationId={PublicationId} ErrorType={ErrorType}",id,ex.GetType().Name);
                }
            }
        }finally{WorkflowStore.Sql(c,null,"select pg_advisory_unlock(72919349)");}
    }

}
