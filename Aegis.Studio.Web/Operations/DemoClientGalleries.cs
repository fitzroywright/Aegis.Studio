using System.Security.Cryptography;
using System.Text.Json;
using Aegis.Studio.Web.Intake;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Workflow;
using Common.Storage;
using Microsoft.Extensions.Logging.Abstractions;

namespace Aegis.Studio.Web.Operations;

internal static class DemoClientGalleries
{
    private const string Actor = "Demo gallery seed";

    internal static void Seed(StudioDatabase database, IFileStorage storage)
    {
        var assembly = typeof(DemoClientGalleries).Assembly;
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        WorkflowStore.Sql(c,tx,"select set_config('studio.demo_seed','true',true)");
        foreach (var (jobNumber, approved) in new[] { (202,true), (201,false), (107,true), (103,false) })
        {
            Guid job = DemoDataExpansion.Id(41,jobNumber);
            Guid submission = Guid.NewGuid();
            var manifest = new List<object>();
            for (int number = 1; number <= 3; number++)
            {
                string fileName = $"demo-proof-{number}.png";
                using var resource = assembly.GetManifestResourceStream("Demo.Gallery."+fileName)
                    ?? throw new InvalidOperationException("A bundled synthetic demo photograph is missing.");
                using var image = new MemoryStream();
                resource.CopyTo(image);
                image.Position=0;
                var asset = Guid.NewGuid();
                var version = Guid.NewGuid();
                string assetKey = $"demo-client-gallery/{fileName}";
                string path = $"{job:N}/{version:N}/{fileName}";
                storage.StoreAsync(new StorageWriteRequest("VersionStore/"+path,image,"image/png",fileName,"Studio",
                    new Dictionary<string,string> { ["Demo"]="true", ["JobId"]=job.ToString("D") })).GetAwaiter().GetResult();
                WorkflowStore.Sql(c,tx,"""
                    insert into studio_asset_versions(id,job_id,asset_key,version_number,file_name,content_type,size_bytes,sha256,
                        stored_path,created_by,created_at_utc,demo_source)
                    values($1,$2,$3,1,$4,'image/png',$5,$6,$7,$8,now(),'{"demo":true,"source":"Bundled synthetic demo proof"}')
                    """,version,job,assetKey,fileName,image.Length,Convert.ToHexString(SHA256.HashData(image.ToArray())).ToLowerInvariant(),path,Actor);
                WorkflowStore.Sql(c,tx,"""
                    insert into studio_media_assets(id,job_id,gallery_id,asset_key,production_status,approved_version_id)
                    values($1,$2,$2,$3,$4,$5::uuid)
                    """,asset,job,assetKey,approved?"Ready":"Needs Approval",(object?)(approved?version:null)??DBNull.Value);
                manifest.Add(new { assetId=asset, versionId=version });
            }
            WorkflowStore.Sql(c,tx,"""
                insert into studio_workflow_submissions(id,job_id,kind,revision,manifest,submitted_by,status,reviewed_by,reviewed_at_utc)
                select $1,$2,'Finished',coalesce(max(revision),0)+1,$3::jsonb,$4,$5,
                    case when $5='Approved' then $4 end,case when $5='Approved' then now() end
                from studio_workflow_submissions where job_id=$2 and kind='Finished'
                """,submission,job,JsonSerializer.Serialize(manifest),Actor,approved?"Approved":"Pending");
            if (approved)
                WorkflowStore.Sql(c,tx,"""
                    insert into studio_workflow_publications(id,job_id,submission_id,reference,provider,actor)
                    values($1,$2,$3,$4,'DemoSynthetic',$5)
                    """,Guid.NewGuid(),job,submission,"Synthetic demo proofs",Actor);
        }
        tx.Commit();
    }

    internal static async Task<bool> Publish(StudioDatabase database,IFileStorage storage,IConfiguration configuration,IHostEnvironment environment)
    {
        if (!configuration.GetValue<bool>("PublicSite:DemoGalleryPublicationEnabled") ||
            !(environment.IsDevelopment() || environment.IsEnvironment("Demo")) ||
            ExternalIntegrationIsolation.Enabled(configuration)) return false;
        var publications=new Dictionary<Guid,Guid>();
        using(var c=database.OpenConnection())
        using(var q=WorkflowStore.Command(c,null,"""
            select id,job_id from studio_workflow_publications where provider='DemoSynthetic' and actor=$1
            """,Actor))
        using(var reader=q.ExecuteReader())while(reader.Read())publications.Add(reader.GetGuid(1),reader.GetGuid(0));
        using var site=new PublicSiteClient(configuration);
        var worker=new GalleryPushWorker(database,storage,configuration,NullLogger<GalleryPushWorker>.Instance);
        await worker.Synchronize(site,CancellationToken.None,publications.Values.ToArray());
        Guid live=publications[DemoDataExpansion.Id(41,202)];
        if(!await GalleryPushWorker.PublishReviewed(database,site,live,Actor,CancellationToken.None))
            throw new InvalidOperationException("The synthetic demo gallery could not be published.");
        return true;
    }
}
