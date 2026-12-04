using System.Security.Claims;
using System.Text.Json;
using Aegis.Studio.Web.Crm;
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
    internal const string FrontDeskUser = "demo.frontdesk";
    internal const string ReviewerUser = "demo.production";
    private static readonly Guid FrontDeskCrmRoleId = Guid.Parse("7a7d221b-8672-4cd6-85b3-4db86d05b132");
    internal static readonly Guid GraduationPortraits = Guid.Parse("de100000-0000-4000-0093-000000000004");
    internal static readonly Guid CorporateEvent = Guid.Parse("de100000-0000-4000-0093-000000000110");
    private const int LiveJobNumber = 202;
    private const int ProofCount = 3;
    private static readonly (int JobNumber, bool Approved, bool Export)[] Scenarios =
        [(LiveJobNumber, true, true), (201, false, false), (107, true, true), (103, false, false),
         (304, false, false), (401, true, false)];

    internal static bool PreviewEnabled(IConfiguration config, IHostEnvironment environment) =>
        (environment.IsDevelopment() || environment.IsEnvironment("Demo")) &&
        config.GetValue<bool>("PublicSite:DemoGalleryPreviewEnabled") && !ExternalIntegrationIsolation.Enabled(config);

    internal static async Task<string> Preview(StudioDatabase database, IConfiguration config, Guid job,
        ClaimsPrincipal user, CancellationToken ct)
    {
        using var c = database.OpenConnection();
        if (!WorkflowStore.Exists(c,null,
            "select exists(select 1 from studio_jobs j where j.id=$1 and "+DemoJobScope.Predicate+")",job))
            throw new KeyNotFoundException();
        // The preview uses bundled proofs and a dedicated synthetic client. No workflow
        // publication, submission approval, or real client identity is created or altered.
        Guid client = Guid.Parse("de000000-0000-4000-0150-000000000001");
        Guid gallery = Guid.Parse("de000000-0000-4000-0150-000000000002");
        var items = Enumerable.Range(1,ProofCount).Select(number => new
        {
            versionId = DemoDataExpansion.Id(150,number+2),
            fileName = $"demo-proof-{number}.png"
        }).ToArray();
        using var site = new PublicSiteClient(config);
        var staged = await site.PostJson("/api/v1/galleries",new
        {
            id=gallery,clientId=client,title="Studio Demo Gallery",previewOnly=true,items
        },ct);
        var stored=staged.GetProperty("storedVersionIds").EnumerateArray().Select(x=>x.GetGuid()).ToHashSet();
        foreach (var item in items.Where(i=>!stored.Contains(i.versionId)))
        {
            await using var image=typeof(DemoClientGalleries).Assembly.GetManifestResourceStream("Demo.Gallery."+item.fileName)
                ?? throw new InvalidOperationException("A bundled synthetic demo photograph is missing.");
            await site.PutFile($"/api/v1/galleries/{gallery:D}/media/{item.versionId:D}",image,"image/png",ct);
        }
        var origin = FrontDeskClientGalleries.WebsiteOrigin(config);
        string url=await FrontDeskClientGalleries.StaffUrl(site,origin,client,gallery,true,ct);
        WorkflowStore.Sql(c,null,"""
            insert into studio_operational_audit(id,job_id,action,user_name,detail,created_at_utc)
            values($1,$2,'ClientGallery:demo-preview',$3,$4,now())
            """,Guid.NewGuid(),job,WorkflowStore.Name(user),gallery.ToString("D"));
        return url;
    }

    internal static void Seed(StudioDatabase database)
    {
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        WorkflowStore.Sql(c,tx,"select set_config('studio.demo_seed','true',true)");
        foreach (var (jobNumber, approved, export) in Scenarios)
        {
            Guid job = DemoDataExpansion.Id(41,jobNumber);
            Guid submission = Guid.NewGuid();
            string title = (string)WorkflowStore.Scalar(c,tx,"select title from studio_jobs where id=$1",job)!;
            var manifest = new List<(Guid Asset, Guid Version, string Sha256)>();
            using (var command = WorkflowStore.Command(c, tx, """
                select id,version,sha256 from (
                    select distinct on (v.sha256) a.id,v.id version,v.sha256,a.asset_key
                    from studio_media_assets a join studio_asset_versions v on v.job_id=a.job_id and v.asset_key=a.asset_key
                    where a.job_id=$1 and v.demo_source->>'source' like $2
                    order by v.sha256,v.version_number desc,a.asset_key
                ) selected order by asset_key limit 12
                """, job, "aegis-demo-resource://" + DemoDataExpansion.PhotoCategory(title) + "/%"))
            using (var reader = command.ExecuteReader()) while (reader.Read())
                manifest.Add((reader.GetGuid(0),reader.GetGuid(1),reader.GetString(2)));
            if (manifest.Count == 0)
                throw new InvalidOperationException($"The approved demo library has no prepared photographs for '{title}'.");
            foreach (var photo in manifest)
                WorkflowStore.Sql(c,tx,
                    "update studio_media_assets set production_status=$2,approved_version_id=$3::uuid where id=$1",
                    photo.Asset,approved?"Ready":"Needs Approval",approved?(object)photo.Version:DBNull.Value);
            if (!approved)
            {
                WorkflowStore.SetStage(c, tx, job, "Awaiting Approval");
                WorkflowStore.CreateSubmission(c, tx, job, "Finished", Actor);
                // Workflow writes also pass the job edit check in workspace authorization.
                WorkflowStore.Sql(c, tx, """
                    insert into studio_job_members(job_id,user_name,display_name,is_active,access_job,view_job,edit_job,created_at_utc,updated_at_utc)
                    values($1,$2,'Demo Production Manager',true,true,true,true,now(),now())
                    on conflict(job_id,user_name) do update set
                        is_active=true,access_job=true,view_job=true,edit_job=true,updated_at_utc=now()
                    """, job, ReviewerUser);
                continue;
            }
            WorkflowStore.SetStage(c,tx,job,"Ready for Delivery");
            WorkflowStore.Sql(c,tx,"""
                insert into studio_workflow_submissions(id,job_id,kind,revision,manifest,submitted_by,status,reviewed_by,reviewed_at_utc)
                select $1,$2,'Finished',coalesce(max(revision),0)+1,$3::jsonb,$4,'Approved',$4,now()
                from studio_workflow_submissions where job_id=$2 and kind='Finished'
                """,submission,job,JsonSerializer.Serialize(manifest.Select(photo => new { assetId=photo.Asset, versionId=photo.Version, sha256=photo.Sha256 })),Actor);
            if (!export) continue;
            WorkflowStore.Sql(c,tx,"""
                insert into studio_workflow_publications(id,job_id,submission_id,reference,provider,actor)
                values($1,$2,$3,$4,'DemoSynthetic',$5)
                """,Guid.NewGuid(),job,submission,"Synthetic demo proofs",Actor);
        }
        EnsureFrontDeskAccess(c, tx);
        tx.Commit();
    }

    internal static void EnsureFrontDeskAccess(Npgsql.NpgsqlConnection c, Npgsql.NpgsqlTransaction tx)
    {
        WorkflowStore.Sql(c, tx, """
            insert into studio_workspace_members(workspace_id,user_name,display_name,is_active,access_workspace,can_view,view_attachments,created_at_utc,updated_at_utc)
            select distinct scope.workspace_id,$1,'Demo Front Desk',true,true,true,true,now(),now()
            from studio_jobs j join studio_clients c on c.id=j.client_id
            cross join lateral (values(j.workspace_id),(c.primary_workspace_id)) scope(workspace_id)
            where j.id=any($2) and scope.workspace_id is not null
            on conflict(workspace_id,user_name) do update set
                is_active=true,access_workspace=true,can_view=true,view_attachments=true,updated_at_utc=now()
            """, FrontDeskUser, Scenarios.Select(s => DemoDataExpansion.Id(41, s.JobNumber)).Concat([GraduationPortraits, CorporateEvent]).ToArray());

        // Older databases retain the shared Front Desk definition across demo resets.
        // Give the demo login its CRM permissions without editing the shared role.
        WorkflowStore.Sql(c, tx, """
            insert into studio_global_operational_roles(id,name,description,is_active,created_at_utc,updated_at_utc)
            values($1,'Demo Front Desk CRM','CRM permissions for the seeded Front Desk demo login.',true,now(),now())
            on conflict(id) do nothing
            """, FrontDeskCrmRoleId);
        if (WorkflowStore.Exists(c, tx, """
            select exists(select 1 from studio_global_operational_role_members where role_id=$1 and lower(user_name)<>$2)
                or exists(select 1 from studio_directory_group_roles where role_id=$1)
            """, FrontDeskCrmRoleId, FrontDeskUser))
            throw new InvalidOperationException("The demo CRM role is assigned outside Demo Front Desk. Review its memberships before recreating the demo.");

        WorkflowStore.Sql(c, tx, """
            insert into studio_global_operational_role_permissions(role_id,permission_key)
            select $1,unnest($2::text[]) on conflict do nothing
            """, FrontDeskCrmRoleId, GlobalOperationalRoleStore.FrontDeskCrmPermissions.Append(Finance.FinancialPermissions.CreateQuotes).ToArray());
        WorkflowStore.Sql(c, tx, """
            insert into studio_global_operational_role_members(role_id,user_name,display_name,is_active,created_at_utc,updated_at_utc)
            values($1,$2,'Demo Front Desk',true,now(),now())
            on conflict(role_id,user_name) do update set is_active=true,updated_at_utc=now()
            """, FrontDeskCrmRoleId, FrontDeskUser);
    }

    internal static void Validate(StudioDatabase database, Action<DemoSeedProgress>? report)
    {
        report?.Invoke(new(99, "Validating client galleries", 0, Scenarios.Length, "Checking approval and Front Desk access for the seeded galleries."));
        var frontDesk = DemoStaff(FrontDeskUser);
        var reviewer = DemoStaff(ReviewerUser);
        var access = new JobAccessService(database);
        var roles = new GlobalOperationalRoleStore(database);
        if (!roles.HasRole(frontDesk, StudioRoleNames.FrontDesk))
            throw new InvalidOperationException("Demo Front Desk is missing the global Front Desk role.");
        if (!FrontDeskBookingRequestEndpoints.Allowed(frontDesk, database) || !roles.HasPermission(frontDesk, CrmPermissions.View))
            throw new InvalidOperationException("Demo Front Desk is missing global Front Desk permissions. Check View All Jobs, Billing and CRM View.");
        if (!roles.HasRole(reviewer, StudioRoleNames.ProductionManager))
            throw new InvalidOperationException("Demo Production Manager is missing the global Production Manager role.");
        var scope = new CrmAccess(database, frontDesk);

        using var c = database.OpenConnection();
        foreach (var (jobNumber, approved, export) in Scenarios)
        {
            Guid job = DemoDataExpansion.Id(41, jobNumber);
            using var q = WorkflowStore.Command(c, null, """
                select j.title,c.id,j.status,s.id,p.id,j.workspace_id,c.primary_workspace_id
                from studio_jobs j
                left join studio_clients c on c.id=j.client_id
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
            Guid? jobWorkspace = r.IsDBNull(5) ? null : r.GetGuid(5);
            Guid? clientWorkspace = r.IsDBNull(6) ? null : r.GetGuid(6);
            r.Close();

            bool validStage = approved ? stage is "Ready for Delivery" or "Delivered" or "Completed" : stage == "Awaiting Approval";
            if (!validStage || export != publication.HasValue)
                throw new InvalidOperationException($"Demo job '{title}' has an inconsistent approval or publication state.");
            if (!approved && access.GetPermissions(reviewer, job) is not { AccessJob: true, ViewJob: true, EditJob: true })
                throw new InvalidOperationException($"Demo Production Manager is missing job access, view or edit permissions for '{title}'.");

            if (jobWorkspace is null || !scope.Workspaces.Contains(jobWorkspace.Value))
                throw new InvalidOperationException($"Demo Front Desk is missing job workspace access for '{title}' ({jobWorkspace}).");
            if (clientWorkspace is Guid primary && !scope.Workspaces.Contains(primary))
                throw new InvalidOperationException($"Demo Front Desk is missing client workspace access for '{title}' ({primary}).");
            if (access.GetPermissions(frontDesk, job) is not { AccessJob: true, ViewJob: true, ViewAttachments: true })
                throw new InvalidOperationException($"Demo Front Desk is missing job access, view or attachment permissions for '{title}'.");

            FrontDeskClientGalleries.Gallery? gallery;
            try
            {
                gallery = FrontDeskClientGalleries.Read(database, frontDesk, access, client, publication ?? submission).SingleOrDefault();
            }
            catch (Exception error) when (error is UnauthorizedAccessException or KeyNotFoundException)
            {
                throw new InvalidOperationException($"Demo Front Desk client access failed for '{title}' (client {client:D}, job {job:D}): {error.GetType().Name}.", error);
            }
            if (gallery is null || gallery.JobId != job || gallery.HasPublication != export ||
                gallery.Status != (export ? "Preparing" : approved ? "Ready to Prepare" : "Awaiting Approval") ||
                gallery.PhotoCount < 1)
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
        foreach (var scenario in Scenarios.Where(s => s.Export))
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
            var count = (int)WorkflowStore.Scalar(c, null, """
                select jsonb_array_length(s.manifest) from studio_workflow_submissions s
                join studio_workflow_publications p on p.submission_id=s.id where p.id=$1
                """, publication)!;
            if (export != expectedExport || !GalleryPushWorker.CanPublish(database, publication) ||
                website is null || website.Id != publication || website.State != expected || website.PhotoCount != count ||
                website.PreviewsReady != true)
                throw new InvalidOperationException($"The Public Site did not confirm demo gallery {jobNumber} as {expected} with all {count} photographs ready.");
            _ = await FrontDeskClientGalleries.StaffUrl(site, FrontDeskClientGalleries.WebsiteOrigin(configuration),
                client, publication, expected == "Staged", CancellationToken.None);
        }
    }
}
