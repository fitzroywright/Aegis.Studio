using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using System.Security.Claims;
using Aegis.Studio.Web.FrontDesk;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Aegis.Studio.Web.Intake;
using Aegis.Studio.Domain.Pricing;
using Aegis.Studio.Web.Finance;
using Aegis.Studio.Web.Pos;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.FileProviders;
using Aegis.Studio.Web.PublicApi;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Workflow;
using Common.Storage;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Npgsql;
using Xunit;

namespace Aegis.Studio.Web.Tests;

public sealed class ReferenceGallerySyncTests
{
    private static IConfiguration Config()=>new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string,string?>
    {
        ["PublicSite:BaseUrl"]="https://reference.example.test/",
        ["PublicSite:IntegrationToken"]="test-only-scoped-key-at-least-32-characters"
    }).Build();

    [StudioPostgresFact]
    public void ClientGalleryListScopesOtherJobsAndReflectsPublicationStages()
    {
        using var f = new GalleryFixture();
        var db=f.Context.Database;
        f.Export("Published");
        new StudioQuoteStore(db).Migrate();
        new StudioAccountsStore(db).EnsureSchema();
        Aegis.Studio.Web.Crm.CrmStore.Migrate(db);
        var roles=new GlobalOperationalRoleStore(db);
        roles.EnsureSchema();
        Guid role=(Guid)f.Scalar("select id from studio_global_operational_roles where name='Front Desk'");
        roles.SaveMember(role,new("desk","Desk",true));
        var desk=new ClaimsPrincipal(new ClaimsIdentity([new("login_name","desk"),new(ClaimTypes.Name,"desk")],"Test"));
        var admin=new ClaimsPrincipal(new ClaimsIdentity([new("login_name","admin"),new(ClaimTypes.Role,"Administrator")],"Test"));
        var restricted=Guid.NewGuid();
        f.Sql("insert into studio_workspaces(id,name,created_at_utc,updated_at_utc) values($1,'Other workspace',now(),now())",restricted);
        f.Sql("""
            insert into studio_workspace_members(workspace_id,user_name,display_name,is_active,access_workspace,can_view,created_at_utc,updated_at_utc)
            values($1,'desk','Desk',true,true,true,now(),now())
            """,f.Context.Workspace);
        Guid AddJob(Guid workspace, string status)
        {
            Guid job=Guid.NewGuid(),conversation=Guid.NewGuid();
            f.Sql("""
                insert into studio_conversations(id,workspace_id,subject,contact_name,contact_address,channel,created_at_utc)
                values($1,$2,'Gallery','Client','test@example.test','Email',now())
                """,conversation,workspace);
            f.Sql("""
                insert into studio_jobs(id,workspace_id,conversation_id,title,client_name,client_id,status,created_at_utc)
                values($1,$2,$3,'Another job','Client',$4,'Awaiting Approval',now())
                """,job,workspace,conversation,f.Client);
            f.Sql("""
                insert into studio_workflow_submissions(id,job_id,kind,revision,manifest,submitted_by,status)
                values(gen_random_uuid(),$1,'Finished',1,'[{}]'::jsonb,'Test',$2)
                """,job,status);
            return job;
        }
        Guid visible=AddJob(f.Context.Workspace,"Pending"),hidden=AddJob(restricted,"Approved");
        var access=new JobAccessService(db);
        var rows=FrontDeskClientGalleries.Read(db,desk,access,f.Client);
        Assert.Equal(2,rows.Count);
        Assert.Contains(rows,row=>row.JobId==visible&&row.Status=="Awaiting Approval"&&row.PhotoCount==1);
        Assert.Contains(rows,row=>row.Id==f.Publication&&row.Status=="Published / Live"&&row.PublishedAtUtc.HasValue);
        Assert.Contains(FrontDeskClientGalleries.Read(db,admin,access,f.Client),row=>row.JobId==hidden&&row.Status=="Ready to Prepare");
        Assert.Empty(FrontDeskClientGalleries.Read(db,desk,access,f.Client,Guid.NewGuid()));
        Assert.Throws<KeyNotFoundException>(()=>FrontDeskClientGalleries.Read(db,desk,access,Guid.NewGuid()));
        var live=rows.Single(row=>row.Id==f.Publication);
        var website=new FrontDeskClientGalleries.WebsiteGallery(live.Id,"Expired",live.JobTitle,1,live.PublishedAtUtc);
        Assert.Equal("Expired",FrontDeskClientGalleries.ConfirmStatus(live,website,true));
        Assert.Equal("Publication Failed",FrontDeskClientGalleries.ConfirmStatus(live,null,true));
        f.Sql("update studio_gallery_exports set state='Revoked' where publication_id=$1",f.Publication);
        Assert.Equal("Revoked",Assert.Single(FrontDeskClientGalleries.Read(db,desk,access,f.Client,f.Publication)).Status);
    }

    [StudioPostgresFact]
    public async Task ReviewedPublicationRecordsActorAndKeepsFailedReviewRetryable()
    {
        using var f = new GalleryFixture();
        f.Export("PendingReview");
        using var failed=new PublicSiteClient(Config(),new Handler(_=>Task.FromResult(new HttpResponseMessage(HttpStatusCode.Conflict))));
        var rejected = await Assert.ThrowsAsync<PublicSiteResponseException>(() =>
            GalleryPushWorker.PublishReviewed(f.Context.Database,failed,f.Publication,"desk",CancellationToken.None));
        Assert.Equal(HttpStatusCode.Conflict,rejected.StatusCode);
        Assert.Equal("PendingReview",f.Scalar("select state from studio_gallery_exports where publication_id=$1",f.Publication));
        Assert.Equal("PublicationFailed",f.Scalar("select last_error from studio_gallery_exports where publication_id=$1",f.Publication));
        using var published=new PublicSiteClient(Config(),new Handler(_=>Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK){Content=JsonContent.Create(new{state="Published"})})));
        Assert.True(await GalleryPushWorker.PublishReviewed(f.Context.Database,published,f.Publication,"desk",CancellationToken.None));
        Assert.True(await GalleryPushWorker.PublishReviewed(f.Context.Database,published,f.Publication,"desk",CancellationToken.None));
        Assert.Equal("Published",f.Scalar("select state from studio_gallery_exports where publication_id=$1",f.Publication));
        Assert.Equal(1L,f.Scalar("select count(*) from studio_operational_audit where action='ClientGallery:publish' and user_name='desk'"));
    }

    [StudioPostgresFact]
    public async Task WithdrawalRequiresTheExportClientAndRecordsOneAuditAfterRemoteRevocation()
    {
        using var f=new GalleryFixture();
        f.Export("Published");
        int calls=0;
        using var site=new PublicSiteClient(Config(),new Handler(async request=>
        {
            calls++;
            Assert.EndsWith($"/galleries/{f.Publication:D}/revoke",request.RequestUri!.AbsolutePath);
            var body=await request.Content!.ReadFromJsonAsync<JsonElement>();
            Assert.Equal(f.Client,body.GetProperty("clientId").GetGuid());
            return new HttpResponseMessage(HttpStatusCode.OK){Content=JsonContent.Create(new{state="Revoked"})};
        }));
        var db=f.Context.Database;
        var operation=Guid.NewGuid();
        Assert.False(await GalleryPushWorker.Withdraw(db,site,f.Publication,Guid.NewGuid(),operation,"admin","Consent withdrawn",CancellationToken.None));
        Assert.Equal(0,calls);
        using var failing=new PublicSiteClient(Config(),new Handler(_=>Task.FromResult(new HttpResponseMessage(HttpStatusCode.ServiceUnavailable))));
        await Assert.ThrowsAsync<PublicSiteResponseException>(()=>GalleryPushWorker.Withdraw(
            db,failing,f.Publication,f.Client,operation,"admin","Consent withdrawn",CancellationToken.None));
        Assert.Equal("Published",f.Scalar("select state from studio_gallery_exports where publication_id=$1",f.Publication));
        Assert.True(await GalleryPushWorker.Withdraw(db,site,f.Publication,f.Client,operation,"admin","Consent withdrawn",CancellationToken.None));
        Assert.True(await GalleryPushWorker.Withdraw(db,site,f.Publication,f.Client,operation,"admin","Consent withdrawn",CancellationToken.None));
        Assert.Equal(1,calls);
        Assert.Equal("Revoked",f.Scalar("select state from studio_gallery_exports where publication_id=$1",f.Publication));
        Assert.False(GalleryPushWorker.CanPublish(db,f.Publication));
        Assert.Equal(1L,f.Scalar("select count(*) from studio_operational_audit where action='ClientGallery:withdraw' and detail like '%Consent withdrawn'"));
    }

    [StudioPostgresFact]
    public async Task OutboundDeliveryGrantsFollowCurrentClientVersionsAndFinancialRelease()
    {
        using var f = new GalleryFixture();
        var database = f.Context.Database;
        new StudioAccountsStore(database).EnsureSchema();
        f.Export("Published");
        f.Sql("insert into studio_financial_events(id,job_id,kind,amount,created_at_utc) values(gen_random_uuid(),$1,'Charge',1000,now())", f.Context.Job);
        var configuration = new ConfigurationBuilder().AddConfiguration(Config()).AddInMemoryCollection(
            new Dictionary<string, string?> { ["PublicSite:CustomerDownloadsEnabled"] = "true" }).Build();
        var grants = new List<JsonElement>();
        using var site = new PublicSiteClient(configuration, new Handler(async request =>
        {
            Assert.Equal(HttpMethod.Put, request.Method);
            Assert.EndsWith($"/galleries/{f.Publication:D}/delivery-grant", request.RequestUri!.AbsolutePath);
            var grant = await request.Content!.ReadFromJsonAsync<JsonElement>();
            Assert.Equal(f.Client, grant.GetProperty("clientId").GetGuid());
            grants.Add(grant);
            return Json(new { applied = true });
        }));
        var worker = new GalleryDeliveryWorker(database, configuration, NullLogger<GalleryDeliveryWorker>.Instance);

        async Task<Guid[]> Refresh()
        {
            f.Sql("update studio_gallery_delivery_sync set checked_at=now()-interval '2 minutes'");
            await worker.Synchronize(site, CancellationToken.None);
            return grants[^1].GetProperty("versionIds").EnumerateArray().Select(value => value.GetGuid()).ToArray();
        }

        Assert.Empty(await Refresh());
        f.Sql("insert into studio_financial_events(id,job_id,kind,amount,created_at_utc) values(gen_random_uuid(),$1,'Payment',1000,now())", f.Context.Job);
        Assert.Equal(new[] { f.Version }, await Refresh());
        Assert.InRange(grants[^1].GetProperty("expiresAt").GetDateTimeOffset(),
            DateTimeOffset.UtcNow.AddSeconds(90), DateTimeOffset.UtcNow.AddSeconds(120));
        f.Sql("insert into studio_financial_events(id,job_id,kind,amount,created_at_utc) values(gen_random_uuid(),$1,'Refund',-100,now())", f.Context.Job);
        Assert.Empty(await Refresh());
        f.Sql("insert into studio_financial_events(id,job_id,kind,amount,created_at_utc) values(gen_random_uuid(),$1,'Payment',100,now())", f.Context.Job);
        Assert.Equal(new[] { f.Version }, await Refresh());
        f.Sql("update studio_gallery_exports set state='Revoked' where publication_id=$1", f.Publication);
        Assert.Empty(await Refresh());
        Assert.Equal(5, grants.Select(value => value.GetProperty("generation").GetInt64()).Distinct().Count());
    }

    [StudioPostgresFact]
    public void MockCheckoutCapturesOnceAndReleasesOnlyPurchasedSyntheticVersions()
    {
        const string hash = "34bb47ce8218ded2023ec953f02ce34b7b30434cf1651537e976378a554c3199";
        using var f = new GalleryFixture();
        f.Export("Published");
        var db = f.Context.Database;
        var studio = new StudioStore(db, new WorkspaceStore(db));
        var pos = new StudioPosStore(db, new PosAuditStore(db));
        var product = new PosCatalogStore(db).Save(new("MOCK-DIGITAL", "Demo digital photograph", "Digital", 1000));
        var pricing = new PricingConfigurationStore(db);
        PricingConfigurationStore.Migrate(db);
        var day = StudioPricing.BusinessDate(DateTimeOffset.UtcNow);
        var coupon = new StudioDiscountRule(Guid.NewGuid(), "Sample coupon", null, DiscountPurpose.Coupon,
            DiscountKind.FixedAmount, 25, day.AddDays(-1), null, true, "DEMO25");
        pricing.Update(pricing.Get().Revision, current => current with
        {
            Rules = [coupon],
            Limits = new(new(10, 50), new(50, 100), new(100, 1000))
        }, "test");
        var env = new TestCheckoutEnvironment();
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["PublicSite:MockGallery:Enabled"] = "true",
            ["PublicSite:MockGallery:Database"] = f.Context.Connection.Database,
            ["PublicSite:MockGallery:PublicationId"] = f.Publication.ToString("D"),
            ["PublicSite:MockGallery:DigitalProductId"] = product.Id.ToString("D")
        }).Build();
        var checkout = new MockGalleryCheckout(db, studio, pos, config, env);
        checkout.EnsureSchema();
        checkout.EnsureSchema();
        var cart = new MockGalleryCart(Guid.NewGuid(), [f.Version], "DEMO25");
        Assert.Equal(404, Assert.Throws<PublicApiException>(() => checkout.Start(f.Publication, f.Client, cart)).Status);
        f.Sql("update studio_asset_versions set sha256=$1 where id=$2", hash, f.Version);
        Assert.Equal(404, Assert.Throws<PublicApiException>(() => checkout.View(f.Publication, Guid.NewGuid())).Status);
        env.EnvironmentName = Environments.Production;
        Assert.Equal(404, Assert.Throws<PublicApiException>(() => checkout.Start(f.Publication, f.Client, cart)).Status);
        env.EnvironmentName = Environments.Development;

        JsonElement State(object value) => JsonSerializer.SerializeToElement(value, PublicV1Store.Json);
        var order = State(checkout.Start(f.Publication, f.Client, cart));
        Assert.Equal("AwaitingPayment", order.GetProperty("status").GetString());
        Assert.Equal(25m, order.GetProperty("discount").GetDecimal());
        Assert.Equal(975m, order.GetProperty("total").GetDecimal());
        Assert.Equal(cart.Id, State(checkout.Start(f.Publication, f.Client, cart)).GetProperty("id").GetGuid());
        Assert.Equal(409, Assert.Throws<PublicApiException>(() =>
            checkout.Start(f.Publication, f.Client, cart with { Id = Guid.NewGuid() })).Status);
        Assert.Equal(403, Assert.Throws<PublicApiException>(() =>
            checkout.DownloadHash(f.Publication, f.Client, f.Version, "demo")).Status);
        Assert.Equal("PendingVerification", State(checkout.Status(f.Publication, f.Client, cart.Id, "delayed")).GetProperty("status").GetString());
        f.Sql("update studio_mock_gallery_orders set verify_after=now()-interval '1 second' where id=$1", cart.Id);
        var paid = State(checkout.Status(f.Publication, f.Client, cart.Id, null));
        Assert.Equal("Captured", paid.GetProperty("status").GetString());
        Assert.StartsWith("POS-", paid.GetProperty("receipt").GetString());
        // Simulate a restart after the existing POS stored payment and receipt, before marking the order captured.
        f.Sql("update studio_mock_gallery_orders set status='PendingVerification',receipt=null where id=$1", cart.Id);
        Assert.Equal(paid.GetProperty("receipt").GetString(),
            State(checkout.Status(f.Publication, f.Client, cart.Id, "declined")).GetProperty("receipt").GetString());
        Assert.Equal(1L, f.Scalar("select count(*) from studio_register_entries where kind='MockGallerySale' and job_id is null and session_id is null"));
        Assert.Equal(0L, f.Scalar("select count(*) from studio_financial_events where job_id=$1", f.Context.Job));
        Assert.Equal(1L, f.Scalar("select count(*) from studio_pos_receipts"));
        Assert.Equal(hash, checkout.DownloadHash(f.Publication, f.Client, f.Version, "demo"));
        Assert.Equal(403, Assert.Throws<PublicApiException>(() =>
            checkout.DownloadHash(f.Publication, f.Client, Guid.NewGuid(), "demo")).Status);
        f.Sql("update studio_gallery_exports set state='Revoked'");
        Assert.Equal(404, Assert.Throws<PublicApiException>(() =>
            checkout.DownloadHash(f.Publication, f.Client, f.Version, "demo")).Status);
    }

    private sealed class TestCheckoutEnvironment : IHostEnvironment
    {
        public string EnvironmentName { get; set; } = Environments.Development;
        public string ApplicationName { get; set; } = "Studio mock checkout tests";
        public string ContentRootPath { get; set; } = "";
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
    }

    [StudioPostgresFact]
    public async Task FailedUploadsAndTimeoutsPersistAndResumeWithoutDuplicateReviewConversations()
    {
        using var f=new GalleryFixture();var config=Config();var requests=new List<string>();bool uploaded=false,fail=true;
        using var site=new PublicSiteClient(config,new Handler(async request=>
        {
            Assert.Equal("reference.example.test",request.RequestUri!.Host);
            requests.Add(request.Method+" "+request.RequestUri.AbsolutePath);
            if(request.Method==HttpMethod.Post)return Json(new{storedVersionIds=uploaded?new[]{f.Version}:Array.Empty<Guid>()});
            uploaded=true;
            Assert.Equal(new byte[]{255,216,255,217},await request.Content!.ReadAsByteArrayAsync());
            if(fail)throw new TaskCanceledException("Lost upload response");
            return Json(new{stored=true});
        }));
        var worker=new GalleryPushWorker(f.Context.Database,new LocalFileStorage(f.Context.Root),config,NullLogger<GalleryPushWorker>.Instance);
        await worker.Synchronize(site,CancellationToken.None);
        Assert.Equal("Failed",f.Scalar("select state from studio_gallery_exports"));
        Assert.Equal("TaskCanceledException",f.Scalar("select last_error from studio_gallery_exports"));
        Assert.Equal(0L,f.Scalar("select count(*) from studio_conversations where channel='Website Gallery'"));
        fail=false;await worker.Synchronize(site,CancellationToken.None);await worker.Synchronize(site,CancellationToken.None);
        Assert.Equal("PendingReview",f.Scalar("select state from studio_gallery_exports"));
        Assert.Equal(DBNull.Value,f.Scalar("select last_error from studio_gallery_exports"));
        Assert.Equal(1L,f.Scalar("select count(*) from studio_conversations where channel='Website Gallery'"));
        Assert.Equal(1L,f.Scalar("select count(*) from studio_conversations where channel='Website Gallery' and job_id is null and not is_closed"));
        Assert.Equal(1L,f.Scalar("select count(*) from studio_messages where external_message_id like 'gallery-publication:%'"));
        Assert.Single(requests,x=>x.StartsWith("PUT "));
        Assert.Equal(2,requests.Count(x=>x=="POST /api/v1/galleries"));
    }

    [StudioPostgresFact]
    public async Task FailedReviewTransactionRollsBackConversationAndCanBeRetried()
    {
        using var f=new GalleryFixture();var config=Config();
        f.Sql("create function reject_review() returns trigger language plpgsql as $$ begin if new.state='PendingReview' then raise exception 'test failure'; end if; return new; end $$");
        f.Sql("create trigger reject_review before insert or update on studio_gallery_exports for each row execute function reject_review()");
        using var site=new PublicSiteClient(config,new Handler(_=>Task.FromResult(Json(new{storedVersionIds=new[]{f.Version}}))));
        var worker=new GalleryPushWorker(f.Context.Database,new LocalFileStorage(f.Context.Root),config,NullLogger<GalleryPushWorker>.Instance);
        await worker.Synchronize(site,CancellationToken.None);
        Assert.Equal("Failed",f.Scalar("select state from studio_gallery_exports"));
        Assert.Equal(0L,f.Scalar("select count(*) from studio_conversations where channel='Website Gallery'"));
        f.Sql("drop trigger reject_review on studio_gallery_exports");
        await worker.Synchronize(site,CancellationToken.None);
        Assert.Equal("PendingReview",f.Scalar("select state from studio_gallery_exports"));
        Assert.Equal(1L,f.Scalar("select count(*) from studio_conversations where channel='Website Gallery'"));
        // Recover a conversation left by the earlier nontransactional implementation.
        f.Sql("delete from studio_gallery_exports");
        await worker.Synchronize(site,CancellationToken.None);
        Assert.Equal(1L,f.Scalar("select count(*) from studio_conversations where channel='Website Gallery'"));
        Assert.Equal(1L,f.Scalar("select count(*) from studio_messages where external_message_id like 'gallery-publication:%'"));
    }

    [StudioPostgresFact]
    public async Task RevocationFailureKeepsStateAndDoesNotPreventOtherRevocations()
    {
        using var f=new GalleryFixture();f.Export("Published");Guid second=Guid.NewGuid();
        f.Sql("insert into studio_workflow_publications(id,job_id,submission_id,reference,provider,actor) select $1,job_id,submission_id,$1::text,provider,actor from studio_workflow_publications where id=$2",second,f.Publication);
        f.Sql("insert into studio_gallery_exports(publication_id,state,job_id,client_id) values($1,'PendingReview',$2,$3)",second,f.Context.Job,f.Client);
        f.Sql("update studio_workflow_submissions set status='Rejected'");
        bool fail=true;var attempted=new List<Guid>();var config=Config();
        using var site=new PublicSiteClient(config,new Handler(request=>
        {
            var id=Guid.Parse(request.RequestUri!.Segments[^2].Trim('/'));attempted.Add(id);
            if(id==f.Publication&&fail)throw new HttpRequestException("Unavailable");
            return Task.FromResult(Json(new{state="Revoked"}));
        }));
        var worker=new GalleryPushWorker(f.Context.Database,new LocalFileStorage(f.Context.Root),config,NullLogger<GalleryPushWorker>.Instance);
        await worker.Synchronize(site,CancellationToken.None);
        Assert.Equal("Published",f.Scalar("select state from studio_gallery_exports where publication_id=$1",f.Publication));
        Assert.Equal("Revoked",f.Scalar("select state from studio_gallery_exports where publication_id=$1",second));
        Assert.Equal(2,attempted.Count);fail=false;await worker.Synchronize(site,CancellationToken.None);
        Assert.Equal("Revoked",f.Scalar("select state from studio_gallery_exports where publication_id=$1",f.Publication));
    }

    [StudioPostgresFact]
    public async Task LostSelectionAcknowledgementReplaysWithoutDuplicateMessagesAndInvalidItemsAreNotAcknowledged()
    {
        using var f=new GalleryFixture();f.Export("Published");Guid valid=Guid.NewGuid(),invalid=Guid.NewGuid();
        var payload=f.Selection(valid);var wrong=f.Selection(invalid,Guid.NewGuid());
        int acknowledgements=0;bool fail=true;var config=Config();
        using var site=new PublicSiteClient(config,new Handler(request=>
        {
            if(request.Method==HttpMethod.Get)
            {
                if(string.IsNullOrEmpty(request.RequestUri!.Query))return Task.FromResult(Json(new{items=new[]{wrong},hasMore=true,nextCursor="page2"}));
                Assert.Equal("?cursor=page2",request.RequestUri.Query);
                return Task.FromResult(Json(new{items=new[]{payload},hasMore=false,nextCursor="done"}));
            }
            Assert.Contains(valid.ToString("D"),request.RequestUri!.AbsolutePath);acknowledgements++;
            if(fail)throw new HttpRequestException("Lost acknowledgement");
            return Task.FromResult(Json(new{importStatus="Imported"}));
        }));
        var worker=new GallerySelectionWorker(f.Context.Database,config,NullLogger<GallerySelectionWorker>.Instance);
        await worker.Synchronize(site,CancellationToken.None);
        Assert.Equal(1L,f.Scalar("select count(*) from studio_website_gallery_selections"));
        fail=false;await worker.Synchronize(site,CancellationToken.None);
        Assert.Equal(2,acknowledgements);
        Assert.Equal(1L,f.Scalar("select count(*) from studio_messages where external_message_id like 'gallery-selection:%'"));
        Assert.Equal(false,f.Scalar("select is_closed from studio_conversations where id=$1",f.JobConversation));
        Assert.Contains("Portrait.jpg",(string)f.Scalar("select body from studio_messages where external_message_id like 'gallery-selection:%'"));
        Assert.Equal(f.JobConversation,f.Scalar("select conversation_id from studio_messages where external_message_id like 'gallery-selection:%'"));
        var store=new GallerySelectionStore(f.Context.Database);
        Assert.Throws<ArgumentException>(()=>store.Import("https://reference.example.test",f.Selection(valid,Guid.NewGuid())));
        Assert.Throws<ArgumentException>(()=>store.Import("https://reference.example.test",f.Selection(Guid.NewGuid(),client:Guid.NewGuid())));
        // Historical snapshots remain valid after revocation; they were accepted before it.
        f.Sql("update studio_gallery_exports set state='Revoked'");
        Assert.Equal(f.JobConversation,store.Import("https://reference.example.test",payload));
    }

    [StudioPostgresFact]
    public async Task PartialPageFailuresDoNotStarveLaterPagesAndRestartRetriesPendingSelections()
    {
        using var f=new GalleryFixture();f.Export("Published");var config=Config();
        var selections=Enumerable.Range(0,102).Select(_=>f.Selection(Guid.NewGuid())).ToArray();
        var ids=selections.Select(x=>x.GetProperty("reference").GetGuid()).ToArray();
        var acknowledged=new HashSet<Guid>();var paths=new List<string>();var attempts=new List<Guid>();
        bool fail=true;
        // The first import fails transactionally; the second import commits but
        // loses its acknowledgement response. Other items must still progress.
        f.Sql($"create function reject_first_selection() returns trigger language plpgsql as $$ begin if new.external_id='{ids[0]:D}'::uuid then raise exception 'temporary import failure'; end if; return new; end $$");
        f.Sql("create trigger reject_first_selection before insert on studio_website_gallery_selections for each row execute function reject_first_selection()");
        using var site=new PublicSiteClient(config,new Handler(request=>
        {
            Assert.Equal("reference.example.test",request.RequestUri!.Host);
            if(request.Method==HttpMethod.Get)
            {
                paths.Add(request.RequestUri.PathAndQuery);
                int after=string.IsNullOrEmpty(request.RequestUri.Query)?0:int.Parse(request.RequestUri.Query[8..]);
                var pending=Enumerable.Range(after,selections.Length-after).Where(i=>!acknowledged.Contains(ids[i])).Take(51).ToArray();
                var page=pending.Take(50).ToArray();
                return Task.FromResult(Json(new{items=page.Select(i=>selections[i]),hasMore=pending.Length>50,nextCursor=(page.LastOrDefault()+1).ToString()}));
            }
            Assert.Equal(HttpMethod.Post,request.Method);
            var id=Guid.Parse(request.RequestUri.Segments[^2].Trim('/'));attempts.Add(id);
            if(fail&&id==ids[1])throw new HttpRequestException("Acknowledgement request interrupted");
            acknowledged.Add(id);return Task.FromResult(Json(new{importStatus="Imported"}));
        }));
        GallerySelectionWorker Worker()=>new(f.Context.Database,config,NullLogger<GallerySelectionWorker>.Instance);
        await Worker().Synchronize(site,CancellationToken.None);
        Assert.Equal(new[]{"/api/v1/gallery-selections","/api/v1/gallery-selections?cursor=50","/api/v1/gallery-selections?cursor=100"},paths);
        Assert.Empty(PublicSiteSyncStatus.SuccessfulExchanges(f.Context.Database, config));
        Assert.DoesNotContain(ids[0],attempts);Assert.Contains(ids[101],acknowledged);
        Assert.Equal(100,acknowledged.Count);
        Assert.Equal(101L,f.Scalar("select count(*) from studio_website_gallery_selections"));
        f.Sql("drop trigger reject_first_selection on studio_website_gallery_selections");
        fail=false;paths.Clear();
        await Worker().Synchronize(site,CancellationToken.None);
        await Worker().Synchronize(site,CancellationToken.None);
        Assert.All(paths,path=>Assert.Equal("/api/v1/gallery-selections",path));
        Assert.Equal(102,acknowledged.Count);Assert.Equal(2,attempts.Count(x=>x==ids[1]));
        Assert.Equal(102L,f.Scalar("select count(*) from studio_website_gallery_selections"));
        Assert.Equal(102L,f.Scalar("select count(*) from studio_messages where external_message_id like 'gallery-selection:%'"));
        Assert.Contains(GallerySelectionWorker.SyncChannel, PublicSiteSyncStatus.SuccessfulExchanges(f.Context.Database, config).Keys);
    }

    [StudioPostgresFact]
    public async Task InterruptedPageFetchRestartsAtBeginningAndReplaysCommittedImport()
    {
        using var f=new GalleryFixture();f.Export("Published");var config=Config();
        var first=f.Selection(Guid.NewGuid());var second=f.Selection(Guid.NewGuid());
        bool interrupted=true;int firstPageFetches=0,acks=0;
        using var site=new PublicSiteClient(config,new Handler(request=>
        {
            Assert.Equal("reference.example.test",request.RequestUri!.Host);
            if(request.Method==HttpMethod.Post)
            {
                acks++;
                if(interrupted)throw new TaskCanceledException("Lost acknowledgement response");
                return Task.FromResult(Json(new{importStatus="Imported"}));
            }
            if(request.RequestUri.Query.Length==0)
            {
                firstPageFetches++;
                return Task.FromResult(Json(new{items=new[]{first},hasMore=true,nextCursor="second"}));
            }
            Assert.Equal("?cursor=second",request.RequestUri.Query);
            if(interrupted)throw new HttpRequestException("Feed connection interrupted");
            return Task.FromResult(Json(new{items=new[]{second},hasMore=false}));
        }));
        GallerySelectionWorker Worker()=>new(f.Context.Database,config,NullLogger<GallerySelectionWorker>.Instance);
        await Assert.ThrowsAsync<HttpRequestException>(()=>Worker().Synchronize(site,CancellationToken.None));
        Assert.Equal(1L,f.Scalar("select count(*) from studio_website_gallery_selections"));
        interrupted=false;await Worker().Synchronize(site,CancellationToken.None);
        Assert.Equal(2,firstPageFetches);Assert.Equal(3,acks);
        Assert.Equal(2L,f.Scalar("select count(*) from studio_messages where external_message_id like 'gallery-selection:%'"));
    }

    [StudioPostgresFact]
    public async Task CyclicPaginationFailsAndCancelledScanDoesNotImportAnotherItem()
    {
        using var f=new GalleryFixture();f.Export("Published");var config=Config();int pages=0;
        using(var site=new PublicSiteClient(config,new Handler(_=>
        {
            if(++pages>3)throw new HttpRequestException("Cursor loop was not detected");
            return Task.FromResult(Json(new{items=Array.Empty<object>(),hasMore=true,nextCursor=pages==2?"b":"a"}));
        })))
            await Assert.ThrowsAsync<InvalidOperationException>(()=>new GallerySelectionWorker(f.Context.Database,config,NullLogger<GallerySelectionWorker>.Instance).Synchronize(site,CancellationToken.None));
        Assert.Equal(3,pages);
        using var cancellation=new CancellationTokenSource();
        using var cancelledSite=new PublicSiteClient(config,new Handler(_=>
        {
            cancellation.Cancel();
            return Task.FromResult(Json(new{items=new[]{f.Selection(Guid.NewGuid())},hasMore=false}));
        }));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(()=>new GallerySelectionWorker(f.Context.Database,config,NullLogger<GallerySelectionWorker>.Instance).Synchronize(cancelledSite,cancellation.Token));
        Assert.Equal(0L,f.Scalar("select count(*) from studio_website_gallery_selections"));
    }

    private static HttpResponseMessage Json(object value)=>new(HttpStatusCode.OK){Content=JsonContent.Create(value)};

    [StudioPostgresFact]
    public void FrontDeskCannotRepublishRevokedUnapprovedOrReassignedGalleries()
    {
        using var f=new GalleryFixture();f.Export("PendingReview");
        Assert.True(GalleryPushWorker.CanPublish(f.Context.Database,f.Publication));
        f.Sql("update studio_gallery_exports set state='Revoked'");Assert.False(GalleryPushWorker.CanPublish(f.Context.Database,f.Publication));
        f.Sql("update studio_gallery_exports set state='Published'");f.Sql("update studio_workflow_submissions set status='Rejected'");
        Assert.False(GalleryPushWorker.CanPublish(f.Context.Database,f.Publication));
        f.Sql("update studio_workflow_submissions set status='Approved'");f.Sql("update studio_jobs set client_id=null");
        Assert.False(GalleryPushWorker.CanPublish(f.Context.Database,f.Publication));
    }

    [StudioPostgresFact]
    public void SelectionSnapshotAndStaffMessageRollBackTogether()
    {
        using var f=new GalleryFixture();f.Export("Published");var store=new GallerySelectionStore(f.Context.Database);var payload=f.Selection(Guid.NewGuid());
        f.Sql("create function reject_selection_message() returns trigger language plpgsql as $$ begin raise exception 'test failure'; end $$");
        f.Sql("create trigger reject_selection_message before insert on studio_messages for each row execute function reject_selection_message()");
        Assert.Throws<PostgresException>(()=>store.Import("https://reference.example.test",payload));
        Assert.Equal(0L,f.Scalar("select count(*) from studio_website_gallery_selections"));
        Assert.Equal(true,f.Scalar("select is_closed from studio_conversations where id=$1",f.JobConversation));
        f.Sql("drop trigger reject_selection_message on studio_messages");
        Assert.Equal(f.JobConversation,store.Import("https://reference.example.test",payload));
        Assert.Equal(1L,f.Scalar("select count(*) from studio_website_gallery_selections"));
    }

    [StudioPostgresFact]
    public async Task RepeatedExportFailuresDoNotStarveLaterPublications()
    {
        using var f=new GalleryFixture();
        for(int i=0;i<10;i++)f.Sql("insert into studio_workflow_publications(id,job_id,submission_id,reference,provider,actor) select $1,job_id,submission_id,$1::text,provider,actor from studio_workflow_publications where id=$2",Guid.NewGuid(),f.Publication);
        var attempted=new HashSet<Guid>();var config=Config();
        using var site=new PublicSiteClient(config,new Handler(async request=>
        {
            var body=await request.Content!.ReadFromJsonAsync<JsonElement>();attempted.Add(body.GetProperty("id").GetGuid());throw new HttpRequestException("Unavailable");
        }));
        var worker=new GalleryPushWorker(f.Context.Database,new LocalFileStorage(f.Context.Root),config,NullLogger<GalleryPushWorker>.Instance);
        await worker.Synchronize(site,CancellationToken.None);Assert.Equal(10,attempted.Count);
        await worker.Synchronize(site,CancellationToken.None);Assert.Equal(11,attempted.Count);
        Assert.Equal(11L,f.Scalar("select count(*) from studio_gallery_exports where state='Failed'"));
    }
    [StudioPostgresFact]
    public async Task Named_proof_revisions_are_private_reviewable_and_exportable_after_republication()
    {
        using var f = new GalleryFixture();
        f.Export("Published");
        var db = f.Context.Database;
        new PublicV1Store(db).EnsureSchema();
        new GlobalOperationalRoleStore(db).EnsureSchema();
        new StudioEmployeeDirectoryStore(db).EnsureSchema();
        f.Sql("""
            insert into studio_workspace_members(workspace_id,user_name,display_name,is_active,access_workspace,can_view,
              view_attachments,manage_production,created_at_utc,updated_at_utc)
            values($1,'proof-producer','Production reviewer',true,true,true,true,true,now(),now())
            """, f.Context.Workspace);
        f.Sql("""
            insert into studio_user_profiles(id,user_name,display_name,email_enabled,in_app_enabled,slack_enabled,teams_enabled,
              new_workspace_message,job_assigned,booking_changed,payment_changed,job_status_changed,mentions_and_replies,
              delivery_mode,created_at_utc,updated_at_utc)
            values(gen_random_uuid(),'proof-producer','Production reviewer',false,true,false,false,
              false,false,false,false,true,false,'Immediate',now(),now())
            """);
        f.Sql("insert into studio_workflow_audiences values('Production','proof-producer')");
        f.Sql("set studio.demo_seed='false'");

        const string filename = "=Portrait, \"One\".JPG";
        f.Sql("update studio_asset_versions set file_name=$2 where id=$1", f.Version, filename);
        Guid albums = Guid.NewGuid(), prints = Guid.NewGuid();
        JsonElement Draft(Guid reference, Guid listId, string listName, int revision, string note) =>
            JsonSerializer.SerializeToElement(new
            {
                reference, publicationId = f.Publication, clientId = f.Client, listId, listName, revision,
                versionIds = new[] { f.Version }, submittedAt = $"2026-10-24T12:0{revision}:00Z",
                items = new[] { new { versionId = f.Version, note, fileName = "untrusted name.jpg" } }
            });
        var store = new GallerySelectionStore(db);
        const string origin = "https://reference.example.test";
        Guid original = Guid.NewGuid(), print = Guid.NewGuid(), revised = Guid.NewGuid(), legacy = Guid.NewGuid();
        Guid legacyWebsite = Guid.NewGuid(), importedBeforeUpgrade = Guid.NewGuid();
        f.Sql("""
            insert into studio_website_gallery_selections(source,external_id,publication_id,client_id,conversation_id,payload)
            values('historical-site',$1,$2,$3,$4,$5::jsonb)
            """,legacyWebsite,f.Publication,f.Client,f.JobConversation,f.Selection(legacyWebsite).GetRawText());
        f.Sql("""
            insert into studio_website_gallery_selections(source,external_id,publication_id,client_id,conversation_id,payload)
            values('older-worker',$1,$2,$3,$4,$5::jsonb)
            """, importedBeforeUpgrade, f.Publication, f.Client, f.JobConversation,
            Draft(importedBeforeUpgrade, Guid.NewGuid(), "Retouching", 1, "Keep this note.\nEven before upgrade.").GetRawText());
        f.ApplyAdditiveMigration();
        f.ApplyAdditiveMigration();
        Assert.Equal(1L, f.Scalar("select count(*) from studio_notifications where workflow_event_key like 'gallery-selection:older-worker:%'"));
        const string originalNote = " first note, \"keep it\"\nnext line";
        var first = Draft(original, albums, "Album Picks", 1, originalNote);
        store.Import(origin, first);
        store.Import(origin, Draft(print, prints, "Prints", 1, "Print this."));
        store.Import(origin, Draft(revised, albums, "Wedding Album", 2, "  =1+2"));
        store.Import(origin, first);
        Assert.Throws<ArgumentException>(() => store.Import(origin, Draft(original, albums, "Album Picks", 1, "changed")));
        Assert.Equal(3L, f.Scalar("select count(*) from studio_messages where external_message_id like 'gallery-selection:%'"));
        Assert.Equal(4L, f.Scalar("""
            select count(*) from studio_notifications where user_name='proof-producer'
            and workflow_event_key like 'gallery-selection:%' and channel='InApp'
            """));
        var legacyPayload = f.Selection(legacy);
        f.Sql("insert into studio_public_v1_selection_submissions values($1,$2,'legacy',$3::jsonb)",
            legacy, f.Publication, legacyPayload.GetRawText());
        var review = new GallerySelectionReview(db);
        Assert.All(review.Read(f.Context.Job), revision => Assert.True(Assert.Single(revision.Items).IsCurrent));
        f.Sql("update studio_gallery_exports set state='PendingReview' where publication_id=$1",f.Publication);
        Assert.All(review.Read(f.Context.Job), revision =>
            Assert.Equal(revision.Reference == legacy, Assert.Single(revision.Items).IsCurrent));
        f.Sql("update studio_gallery_exports set state='Published' where publication_id=$1",f.Publication);

        Guid replacement=Guid.NewGuid(), publication=Guid.NewGuid(), submission=Guid.NewGuid();
        f.Sql("""
            insert into studio_asset_versions(id,job_id,asset_key,version_number,file_name,content_type,size_bytes,sha256,stored_path,created_by,created_at_utc)
            values($1,$2,'portrait',2,'Retouched.jpg','image/jpeg',4,'test','retouched.jpg','Test',now())
            """,replacement,f.Context.Job);
        f.Sql("""
            insert into studio_workflow_submissions(id,job_id,kind,revision,manifest,submitted_by,status)
            values($1,$2,'Finished',2,$3::jsonb,'Test','Approved')
            """,submission,f.Context.Job,JsonSerializer.Serialize(new[]{new{versionId=replacement}}));
        f.Sql("insert into studio_workflow_publications(id,job_id,submission_id,reference,provider,actor) values($1,$2,$3,$1::text,'PublicSite','Test')",
            publication,f.Context.Job,submission);
        f.Sql("insert into studio_gallery_exports(publication_id,state,job_id,client_id,published_at_utc) values($1,'Published',$2,$3,now())",
            publication,f.Context.Job,f.Client);
        f.Sql("update studio_asset_versions set file_name='Renamed after submission.jpg' where id=$1",f.Version);

        var builder = WebApplication.CreateBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseKestrel().UseUrls("http://127.0.0.1:0");
        builder.Services.AddSingleton(new JobAccessService(db));
        builder.Services.AddAuthentication(CookieAuthenticationDefaults.AuthenticationScheme).AddCookie(options =>
        {
            options.Events.OnRedirectToAccessDenied = context =>
            {
                context.Response.StatusCode = 403;
                return Task.CompletedTask;
            };
        });
        builder.Services.AddAuthorization();
        await using var app = builder.Build();
        app.Use(async (context,next) =>
        {
            var name = context.Request.Headers["X-Test-User"] == "proof-producer" ? "proof-producer" : "unrelated-staff";
            context.User = new(new ClaimsIdentity([new(ClaimTypes.Name, name)], "test"));
            await next();
        });
        app.UseAuthorization();
        app.MapGallerySelectionReview(db);
        await app.StartAsync();
        using var http = new HttpClient { BaseAddress = new Uri(app.Urls.Single()) };
        string path = $"/api/jobs/{f.Context.Job:D}/client-selections";
        Assert.Equal(HttpStatusCode.Forbidden, (await http.GetAsync(path)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await http.GetAsync($"{path}/{original:D}/csv")).StatusCode);
        http.DefaultRequestHeaders.Add("X-Test-User","proof-producer");
        var history = (await http.GetFromJsonAsync<GallerySelectionRevision[]>(path))!.ToDictionary(item => item.Reference);
        Assert.Equal(6,history.Count);
        Assert.Equal("Client",history[original].ClientName);
        Assert.Equal("Album Picks",history[original].ListName);
        Assert.Equal("Prints",history[print].ListName);
        Assert.Equal("Wedding Album",history[revised].ListName);
        Assert.Equal(2,history[revised].Revision);
        Assert.Equal("Favourites",history[legacy].ListName);
        Assert.Equal("Favourites",history[legacyWebsite].ListName);
        Assert.Equal(filename,Assert.Single(history[legacyWebsite].Items).FileName);
        Assert.Equal("Retouching", history[importedBeforeUpgrade].ListName);
        Assert.Equal("Keep this note.\nEven before upgrade.", Assert.Single(history[importedBeforeUpgrade].Items).Note);
        Assert.Equal(originalNote,Assert.Single(history[original].Items).Note);
        Assert.Equal("Print this.",Assert.Single(history[print].Items).Note);
        var photo = Assert.Single(history[revised].Items);
        Assert.Equal(filename,photo.FileName);
        Assert.Equal(f.Version,photo.VersionId);
        Assert.Equal("portrait",photo.PhotoReference);
        Assert.False(photo.IsCurrent);
        Assert.EndsWith($"/{f.Version:D}/preview?size=thumbnail",photo.ThumbnailUrl);
        Assert.Equal(HttpStatusCode.NotFound,(await http.GetAsync($"{path}/{Guid.NewGuid():D}/csv")).StatusCode);

        using var csv = await http.GetAsync($"{path}/{revised:D}/csv");
        Assert.Equal(HttpStatusCode.OK,csv.StatusCode);
        Assert.Equal("text/csv",csv.Content.Headers.ContentType!.MediaType);
        Assert.Equal($"Filename,Note,Photo reference,Version reference\r\n\"'=Portrait, \"\"One\"\".JPG\",\"'  =1+2\",\"portrait\",\"{f.Version:D}\"\r\n",
            await csv.Content.ReadAsStringAsync());
    }

    private sealed class Handler(Func<HttpRequestMessage,Task<HttpResponseMessage>> send):HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request,CancellationToken cancellationToken)=>send(request);
    }
    private sealed class GalleryFixture:IDisposable
    {
        public IntegratedWorkflowTests.WorkflowContext Context{get;}=new();
        public Guid Client{get;}=Guid.NewGuid();
        public Guid Publication{get;}=Guid.NewGuid();
        public Guid Version{get;}=Guid.NewGuid();
        public Guid Conversation{get;}=Guid.NewGuid();
        public Guid JobConversation{get;}
        public GalleryFixture()
        {
            JobConversation=(Guid)Scalar("select conversation_id from studio_jobs where id=$1",Context.Job);
            new GlobalOperationalRoleStore(Context.Database).EnsureSchema();
            new StudioEmployeeDirectoryStore(Context.Database).EnsureSchema();
            WorkflowSchema.Ensure(Context.Database);
            PublicSiteSyncStatus.EnsureSchema(Context.Database);
            Sql("set studio.demo_seed='true'");
            Sql("alter table studio_conversations add column if not exists client_id uuid null references studio_clients(id)");
            // Apply the actual additive gallery migration twice, including upgrade compatibility.
            ApplyAdditiveMigration();
            ApplyAdditiveMigration();
            Sql("insert into studio_clients(id,display_name,email) values($1,'Client','test@example.test')",Client);
            Sql("update studio_jobs set client_id=$2,status='Ready for Delivery' where id=$1",Context.Job,Client);
            Sql("insert into studio_asset_versions(id,job_id,asset_key,version_number,file_name,content_type,size_bytes,sha256,stored_path,created_by,created_at_utc) values($1,$2,'portrait',1,'Portrait.jpg','image/jpeg',4,'test','portrait.jpg','Test',now())",Version,Context.Job);
            Guid submission=Guid.NewGuid();
            Sql("insert into studio_workflow_submissions(id,job_id,kind,revision,manifest,submitted_by,status) values($1,$2,'Finished',1,$3::jsonb,'Test','Approved')",submission,Context.Job,JsonSerializer.Serialize(new[]{new{versionId=Version}}));
            Sql("insert into studio_workflow_publications(id,job_id,submission_id,reference,provider,actor) values($1,$2,$3,$1::text,'PublicSite','Test')",Publication,Context.Job,submission);
            Directory.CreateDirectory(Path.Combine(Context.Root,"VersionStore"));File.WriteAllBytes(Path.Combine(Context.Root,"VersionStore","portrait.jpg"),[255,216,255,217]);
        }
        public void ApplyAdditiveMigration()
        {
            using var stream=typeof(IntakeSchema).Assembly.GetManifestResourceStream("Aegis.Studio.Web.Intake.IntakeSchema.sql")!;
            using var reader=new StreamReader(stream);
            string sql=reader.ReadToEnd();
            Sql(sql[sql.IndexOf("create table if not exists studio_website_gallery_access_requests(",StringComparison.Ordinal)..]);
        }
        public void Export(string state)
        {
            Sql("update studio_conversations set is_closed=true where id=$1",JobConversation);
            Sql("insert into studio_conversations(id,workspace_id,subject,contact_name,contact_address,channel,is_closed,created_at_utc,client_id) values($1,$2,'Gallery','Client','test@example.test','Website Gallery',true,now(),$3)",Conversation,Context.Workspace,Client);
            Sql("insert into studio_gallery_exports(publication_id,state,conversation_id,job_id,client_id) values($1,$2,$3,$4,$5)",Publication,state,Conversation,Context.Job,Client);
        }
        public JsonElement Selection(Guid id,Guid? version=null,Guid? client=null)=>JsonSerializer.SerializeToElement(new{reference=id,publicationId=Publication,clientId=client??Client,versionIds=new[]{version??Version},submittedAt="2026-10-24T12:00:00Z",importStatus="Pending"});
        public void Sql(string sql,params object[] values){using var q=Command(sql,values);q.ExecuteNonQuery();}
        public object Scalar(string sql,params object[] values){using var q=Command(sql,values);return q.ExecuteScalar()!;}
        private NpgsqlCommand Command(string sql,object[] values){var q=new NpgsqlCommand(sql,Context.Connection);foreach(var value in values)q.Parameters.AddWithValue(value);return q;}
        public void Dispose()=>Context.Dispose();
    }
}
