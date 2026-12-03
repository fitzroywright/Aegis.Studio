using System.Security.Claims;
using System.Security.Cryptography;
using System.Text.Json;
using Aegis.Studio.Web.FrontDesk;
using Aegis.Studio.Web.Intake;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Workflow;
using Common.Storage;
using Microsoft.Extensions.Logging.Abstractions;

namespace Aegis.Studio.Web.Operations;

internal static class DemoClientGalleries
{
    private const string Actor = "Demo gallery seed";
    private const string FrontDeskUser = "demo.frontdesk";
    private const int LiveJobNumber = 202;
    private const int ProofCount = 3;
    private static readonly (int JobNumber, bool Approved)[] Scenarios = [(LiveJobNumber, true), (201, false), (107, true), (103, false)];

    internal static void Seed(StudioDatabase database, IFileStorage storage)
    {
        var assembly = typeof(DemoClientGalleries).Assembly;
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        WorkflowStore.Sql(c,tx,"select set_config('studio.demo_seed','true',true)");
        foreach (var (jobNumber, approved) in Scenarios)
        {
            Guid job = DemoDataExpansion.Id(41,jobNumber);
            Guid submission = Guid.NewGuid();
            var manifest = new List<object>();
            for (int number = 1; number <= ProofCount; number++)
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
                string sha256 = Convert.ToHexString(SHA256.HashData(image.ToArray())).ToLowerInvariant();
                WorkflowStore.Sql(c,tx,"""
                    insert into studio_asset_versions(id,job_id,asset_key,version_number,file_name,content_type,size_bytes,sha256,
                        stored_path,created_by,created_at_utc,demo_source)
                    values($1,$2,$3,1,$4,'image/png',$5,$6,$7,$8,now(),'{"demo":true,"source":"Bundled synthetic demo proof"}')
                    """,version,job,assetKey,fileName,image.Length,sha256,path,Actor);
                WorkflowStore.Sql(c,tx,"""
                    insert into studio_media_assets(id,job_id,gallery_id,asset_key,production_status,approved_version_id)
                    values($1,$2,$2,$3,$4,$5::uuid)
                    """,asset,job,assetKey,approved?"Ready":"Needs Approval",(object?)(approved?version:null)??DBNull.Value);
                manifest.Add(new { assetId=asset, versionId=version, sha256 });
            }
            if (!approved)
            {
                WorkflowStore.SetStage(c, tx, job, "Awaiting Approval");
                WorkflowStore.CreateSubmission(c, tx, job, "Finished", Actor);
                continue;
            }
            WorkflowStore.Sql(c,tx,"""
                insert into studio_workflow_submissions(id,job_id,kind,revision,manifest,submitted_by,status,reviewed_by,reviewed_at_utc)
                select $1,$2,'Finished',coalesce(max(revision),0)+1,$3::jsonb,$4,'Approved',$4,now()
                from studio_workflow_submissions where job_id=$2 and kind='Finished'
                """,submission,job,JsonSerializer.Serialize(manifest),Actor);
            WorkflowStore.Sql(c,tx,"""
                insert into studio_workflow_publications(id,job_id,submission_id,reference,provider,actor)
                values($1,$2,$3,$4,'DemoSynthetic',$5)
                """,Guid.NewGuid(),job,submission,"Synthetic demo proofs",Actor);
        }
        WorkflowStore.Sql(c, tx, """
            insert into studio_workspace_members(workspace_id,user_name,display_name,is_active,access_workspace,can_view,view_attachments,created_at_utc,updated_at_utc)
            select distinct scope.workspace_id,$1,'Demo Front Desk',true,true,true,true,now(),now()
            from studio_jobs j join studio_clients c on c.id=j.client_id
            cross join lateral (values(j.workspace_id),(c.primary_workspace_id)) scope(workspace_id)
            where j.id=any($2) and scope.workspace_id is not null
            on conflict(workspace_id,user_name) do nothing
            """, FrontDeskUser, Scenarios.Select(s => DemoDataExpansion.Id(41, s.JobNumber)).ToArray());
        tx.Commit();
    }

    internal static void Validate(StudioDatabase database, Action<DemoSeedProgress>? report)
    {
        report?.Invoke(new(99, "Validating client galleries", 0, Scenarios.Length, "Checking approval and Front Desk access for the seeded galleries."));
        var frontDesk = DemoStaff(FrontDeskUser);
        var reviewer = DemoStaff("demo.production");
        var access = new JobAccessService(database);
        if (!new GlobalOperationalRoleStore(database).HasRole(reviewer, StudioRoleNames.ProductionManager))
            throw new InvalidOperationException("The demo Production Manager cannot review finished work.");

        using var c = database.OpenConnection();
        foreach (var (jobNumber, approved) in Scenarios)
        {
            Guid job = DemoDataExpansion.Id(41, jobNumber);
            using var q = WorkflowStore.Command(c, null, """
                select j.title,j.client_id,j.status,s.id,p.id
                from studio_jobs j
                join lateral (
                    select id,status from studio_workflow_submissions
                    where job_id=j.id and kind='Finished' order by revision desc limit 1
                ) s on s.status=$2
                left join studio_workflow_publications p on p.job_id=j.id and p.submission_id=s.id and p.provider='DemoSynthetic'
                where j.id=$1
                """, job, approved ? "Approved" : "Pending");
            using var r = q.ExecuteReader();
            if (!r.Read())
                throw new InvalidOperationException($"Demo job {jobNumber} has no current finished submission in the expected review state.");
            string title = r.GetString(0);
            if (r.IsDBNull(1))
                throw new InvalidOperationException($"Demo job '{title}' has no Studio client for its gallery.");
            Guid client = r.GetGuid(1);
            string stage = r.GetString(2);
            Guid submission = r.GetGuid(3);
            Guid? publication = r.IsDBNull(4) ? null : r.GetGuid(4);
            r.Close();

            bool validStage = approved ? stage is "Ready for Delivery" or "Delivered" or "Completed" : stage == "Awaiting Approval";
            if (!validStage || approved != publication.HasValue)
                throw new InvalidOperationException($"Demo job '{title}' has an inconsistent approval or publication state.");
            if (!approved && !access.HasPermission(reviewer, job, "ViewJob"))
                throw new InvalidOperationException($"The demo Production Manager cannot open '{title}' to approve it.");

            FrontDeskClientGalleries.Gallery? gallery;
            try
            {
                gallery = FrontDeskClientGalleries.Read(database, frontDesk, access, client, publication ?? submission).SingleOrDefault();
            }
            catch (Exception error) when (error is UnauthorizedAccessException or KeyNotFoundException)
            {
                throw new InvalidOperationException($"Demo Front Desk cannot open the client for '{title}'.", error);
            }
            if (gallery is null || gallery.JobId != job || gallery.HasPublication != approved ||
                gallery.Status != (approved ? "Preparing" : "Awaiting Approval") ||
                (approved ? gallery.PhotoCount != ProofCount : gallery.PhotoCount < ProofCount))
                throw new InvalidOperationException($"Demo gallery '{title}' is missing from Front Desk or has the wrong review state.");
        }
    }

    private static ClaimsPrincipal DemoStaff(string userName) =>
        new(new ClaimsIdentity([new Claim("login_name", userName), new Claim(ClaimTypes.Name, userName)], "Demo"));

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
        foreach (var scenario in Scenarios.Where(s => s.Approved))
            await ConfirmWebsiteState(scenario.JobNumber, "Staged");

        Guid live = publications[DemoDataExpansion.Id(41, LiveJobNumber)];
        if (!await GalleryPushWorker.PublishReviewed(database, site, live, Actor, CancellationToken.None))
            throw new InvalidOperationException("The synthetic demo gallery could not be published.");
        await ConfirmWebsiteState(LiveJobNumber, "Published");
        return true;

        async Task ConfirmWebsiteState(int jobNumber, string expected)
        {
            Guid job = DemoDataExpansion.Id(41, jobNumber);
            Guid publication = publications[job];
            using var c = database.OpenConnection();
            var client = (Guid)WorkflowStore.Scalar(c, null, "select client_id from studio_jobs where id=$1", job)!;
            var website = (await FrontDeskClientGalleries.WebsiteStatus(site, client, [publication], CancellationToken.None)).SingleOrDefault();
            string expectedExport = expected == "Published" ? "Published" : "PendingReview";
            string? export = WorkflowStore.Scalar(c, null, """
                select state from studio_gallery_exports
                where publication_id=$1 and job_id=$2 and client_id=$3 and last_error is null
                """, publication, job, client) as string;
            if (export != expectedExport || !GalleryPushWorker.CanPublish(database, publication) ||
                website is null || website.Id != publication || website.State != expected || website.PhotoCount != ProofCount)
                throw new InvalidOperationException($"The Public Site did not confirm demo gallery {jobNumber} as {expected} with {ProofCount} photographs.");
        }
    }
}
