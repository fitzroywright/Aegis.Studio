using System.Security.Claims;
using System.Text;
using Aegis.Studio.Application.EmailRouting;
using Aegis.Studio.Web.Email;
using Aegis.Studio.Web.FrontDesk;
using Aegis.Studio.Web.Media;
using Aegis.Studio.Web.Messaging;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Profiles;
using Aegis.Studio.Web.Production;
using Aegis.Studio.Web.Versioning;
using Common.Storage;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.SignalR;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;
using Npgsql;
using Xunit;

namespace Aegis.Studio.Web.Tests;

// Opt in with STUDIO_TEST_POSTGRES. Each fixture owns a random schema and a temporary storage root.
[Collection("Studio email database")]
public sealed class UnifiedMessagingPersistenceTests
{
    [StudioPostgresFact]
    public async Task InternalSendAndRequestRetryProduceOnePrivateMessageAndNoExternalDelivery()
    {
        using var f=await Fixture.Create();
        var tamara=f.Book.GetAll().Single(e=>e.UserName=="tamara");
        var request=new UnifiedSendRequest(Guid.NewGuid(),null,"Shoot handoff","Ready for production",[tamara.Id]);
        var first=await f.Router.SendAsync(request,new FormFileCollection(),f.Paul,default);
        var repeated=await f.Router.SendAsync(request,new FormFileCollection(),f.Paul,default);
        Assert.Equal(first.MessageId,repeated.MessageId);Assert.Equal(first.ThreadId,repeated.ThreadId);
        Assert.Equal("Incoming",Assert.Single(f.Messages.GetMessages(first.ThreadId,f.Tamara)).Direction);
        Assert.Equal("Outgoing",Assert.Single(f.Messages.GetMessages(first.ThreadId,f.Paul)).Direction);
        Assert.Equal(0,f.Count("studio_outbound_email"));Assert.Equal(0,f.Directory.Calls);
        Assert.Throws<UnauthorizedAccessException>(()=>f.Messages.GetMessages(first.ThreadId,f.Other));
        Assert.Throws<UnauthorizedAccessException>(()=>f.Messages.GetMessages(first.ThreadId,f.Administrator));
        Assert.Equal("Delivered",Assert.Single(f.Router.GetDeliveries(first.ThreadId,f.Tamara)).Status);
    }
    [StudioPostgresFact]
    public async Task ClientExchangePreservesSenderAttachmentsCorrelationAndInboundIdempotency()
    {
        using var f=await Fixture.Create();f.VerifyPaul();
        var client=f.Book.GetOrCreateExternal("Client","client@outside.test");
        var files=Files("brief.txt","Shoot details");
        var sent=await f.Router.SendAsync(new(Guid.NewGuid(),null,"Client booking","Here is the brief",[client.Id]),files,f.Paul,default);
        var outbound=Assert.Single(f.Outbox.GetPending());
        Assert.Equal("paul@studio.test",outbound.FromAddress);Assert.Equal("router@studio.test",outbound.SenderMailbox);
        Assert.NotNull(outbound.RfcMessageId);Assert.Single(f.Attachments.GetForThread(sent.ThreadId));
        var lease=Guid.NewGuid();var claimed=f.Outbox.ClaimNext(["Email"],lease)!;f.Outbox.RecordVerifiedInternetId(claimed.Id,lease,new("fake-provider-id",claimed.RfcMessageId!));f.Outbox.MarkProviderAccepted(claimed.Id,"fake-provider-id",lease);
        var reply=new InboundEmail("<reply@outside.test>",null,"Client","client@outside.test",["router@studio.test"],[],
            new Dictionary<string,string>{{"In-Reply-To",outbound.RfcMessageId!}},"Re: Client booking","Thank you",DateTimeOffset.UtcNow,
            [new("confirmation.txt","text/plain",Encoding.UTF8.GetBytes("Confirmed"))]);
        Assert.True((await f.Intake.ReceiveAsync(reply,default)).Routed);Assert.True((await f.Intake.ReceiveAsync(reply,default)).Routed);
        Assert.Equal(2,f.Messages.GetMessages(sent.ThreadId,f.Paul).Count);Assert.Equal(1,f.Count("studio_inbound_receipts"));
        Assert.Equal(2,f.Attachments.GetForThread(sent.ThreadId).Count);Assert.Single(f.Book.GetAll(), e=>e.EmailAddress=="client@outside.test");
        Assert.Throws<UnauthorizedAccessException>(()=>f.Router.GetDeliveries(sent.ThreadId,f.Tamara));
    }

    [StudioPostgresFact]
    public async Task ConcurrentEmailReferenceRequestsReuseOneShortThreadReference()
    {
        using var f = await Fixture.Create();
        f.VerifyPaul();
        var client = f.Book.GetOrCreateExternal("Client","client@outside.test");
        var sent = await f.Router.SendAsync(new(Guid.NewGuid(),null,"Client booking","Details",[client.Id]),new FormFileCollection(),f.Paul,default);
        var references = await Task.WhenAll(Enumerable.Range(0,4).Select(_ => Task.Run(() => f.Outbox.GetEmailReference(sent.ThreadId,thread:true))));
        string reference = Assert.Single(references.Distinct());
        Assert.Matches(@"^R-[0-9]{6}$",reference);
        var reply = new InboundEmail("<with-reference@outside.test>",null,"Client","client@outside.test",["router@studio.test"],[],
            new Dictionary<string,string>(),$"[{reference}] Booking update","Thank you",DateTimeOffset.UtcNow,[]);
        Assert.True((await f.Intake.ReceiveAsync(reply,default)).Routed);
        Assert.Equal(2,f.Messages.GetMessages(sent.ThreadId,f.Paul).Count);
    }

    [StudioPostgresFact]
    public async Task JobPhotoSendQueuesJpegsWithinBudgetAndUsesOnePrivateLinkAboveIt()
    {
        using var f = await Fixture.Create();
        f.VerifyPaul();
        var staff = new ClaimsPrincipal(new ClaimsIdentity(f.Paul.Claims.Append(new Claim(ClaimTypes.Role,"Administrator")),"test"));
        var db = new StudioDatabase(f.Source);
        var workspace = new WorkspaceStore(db).Create(new("Photos","photos@studio.test","photos",true,1));
        var contact = new StudioClientStore(db).Save(null,new("Client","client@outside.test",null));
        Guid job = Guid.NewGuid(), conversation = Guid.NewGuid();
        using (var c = f.Source.OpenConnection())
        {
            using var insert = new NpgsqlCommand("""
                with created as (
                    insert into studio_conversations(id,workspace_id,subject,contact_name,contact_address,channel,created_at_utc)
                    values($1,$2,'Photos','Client','client@outside.test','Email',now()) returning id
                )
                insert into studio_jobs(id,workspace_id,conversation_id,title,client_name,status,created_at_utc,client_id)
                select $3,$2,id,'Photos','Client','Active Production',now(),$4 from created;
                """, c);
            StudioUnifiedMessaging.Add(insert,conversation,workspace.Id,job,contact.Id);
            insert.ExecuteNonQuery();
        }
        var versions = new StudioVersionStore(db,f.Storage);
        MediaProductionStore.Migrate(db);
        using (var c = f.Source.OpenConnection())
        using (var schema = new NpgsqlCommand(ProductionItems.Schema,c)) schema.ExecuteNonQuery();
        new StudioAccountsStore(db).EnsureSchema();
        JobPhotoLinks.EnsureSchema(db);
        // Configure the private link only in this test environment.
        f.Configuration["PhotoDelivery:LinksEnabled"] = "true";
        f.Configuration["PhotoDelivery:DownloadOrigin"] = "https://studio.test/";
        f.Configuration["PhotoDelivery:LinkSigningKey"] = new string('k',32);

        byte[] jpeg = await File.ReadAllBytesAsync(Path.Combine(AppContext.BaseDirectory,"Fixtures","portrait.jpg"));
        StudioAssetVersion Add(string name, int length)
        {
            var bytes = new byte[length];
            jpeg.CopyTo(bytes,0);
            using var photo = new MemoryStream(bytes,writable:false);
            var version = versions.Add(job,name,name+".jpg","image/jpeg",photo,"paul");
            using var c = f.Source.OpenConnection();
            using var approve = new NpgsqlCommand("update studio_media_assets set approved_version_id=$2 where job_id=$1 and asset_key=$3",c);
            StudioUnifiedMessaging.Add(approve,job,version.Id,name);
            Assert.Equal(1,approve.ExecuteNonQuery());
            return version;
        }

        var first = Add("first",8_000_000);
        var second = Add("second",7_000_000);
        var request = new JobPhotoSendRequest(Guid.NewGuid(),[first.Id,second.Id],"Requested photographs","Good day.");
        Task<JobPhotoSendResult> Send(JobPhotoSendRequest selected) => JobPhotoDelivery.SendAsync(job,selected,staff,db,
            new JobAccessService(db),f.Book,f.Router,f.Messages,f.Storage,f.HostingEnvironment,f.Configuration,default);

        var attached = await Send(request);
        Assert.Equal("Queued",attached.Status);
        Assert.Equal(15_000_000L,(await f.Attachments.ReadForDeliveryAsync(attached.MessageId,default)).Sum(file => (long)file.Content.Length));
        await f.Attachments.AddAsync(attached.MessageId,Files("internal.txt","Internal note")[0],"paul",default);
        Assert.Equal(2,(await f.Attachments.ReadForDeliveryAsync(attached.MessageId,default)).Count);

        var third = Add("third",1_000_000);
        var oversized = request with { RequestId = Guid.NewGuid(), VersionIds = [first.Id,second.Id,third.Id] };
        var linked = await Send(oversized);
        Assert.Equal("Queued",linked.Status);
        Assert.Equal("Link",linked.DeliveryMethod);
        Assert.Equal(linked,await Send(oversized));
        Assert.Empty(await f.Attachments.ReadForDeliveryAsync(linked.MessageId,default));
        Assert.Contains("https://studio.test/photo-download.html#",f.Messages.GetMessages(linked.ThreadId,staff).Single(m => m.Id==linked.MessageId).Body);
        Assert.Equal(1,f.Count("studio_job_photo_links"));
        Assert.Equal(2,f.Count("studio_outbound_email"));
    }
    [StudioPostgresFact]
    public async Task UnknownSendOutcomeIsHeldAndRequiresExplicitReconciliationBeforeRetry()
    {
        using var f=await Fixture.Create();f.VerifyPaul();var client=f.Book.GetOrCreateExternal("Client","client@outside.test");
        var sent=await f.Router.SendAsync(new(Guid.NewGuid(),null,"Booking","Details",[client.Id]),new FormFileCollection(),f.Paul,default);
        Guid lease=Guid.NewGuid();var outbound=f.Outbox.ClaimNext(["Email"],lease)!;
        f.Outbox.MarkAttention(outbound.Id,lease,"ProviderOutcomeUncertain: lost response");
        Assert.Throws<InvalidOperationException>(()=>f.Router.RetryDelivery(outbound.Id,f.Paul,false));
        Assert.Null(f.Outbox.ClaimNext(["Email"],Guid.NewGuid()));
        f.Router.RetryDelivery(outbound.Id,f.Paul,true);
        Assert.Equal(outbound.Id,f.Outbox.ClaimNext(["Email"],Guid.NewGuid())!.Id);
        Assert.Single(f.Router.GetDeliveries(sent.ThreadId,f.Paul));
    }
    [StudioPostgresFact]
    public async Task KnownProviderRejectionCanBeRetriedWithoutUncertainOutcomeAttestation()
    {
        using var f=await Fixture.Create();f.VerifyPaul();var client=f.Book.GetOrCreateExternal("Client","client@outside.test");
        await f.Router.SendAsync(new(Guid.NewGuid(),null,"Booking","Details",[client.Id]),new FormFileCollection(),f.Paul,default);
        Guid lease=Guid.NewGuid();var outbound=f.Outbox.ClaimNext(["Email"],lease)!;
        f.Outbox.MarkAttention(outbound.Id,lease,"ProviderRejected:403");
        f.Router.RetryDelivery(outbound.Id,f.Paul,false);
        Assert.Equal(outbound.Id,f.Outbox.ClaimNext(["Email"],Guid.NewGuid())!.Id);
    }
    [StudioPostgresFact]
    public async Task ExpiredSendingLeaseCannotAutomaticallySendASecondCopy()
    {
        using var f=await Fixture.Create();f.VerifyPaul();var client=f.Book.GetOrCreateExternal("Client","client@outside.test");
        await f.Router.SendAsync(new(Guid.NewGuid(),null,"Booking","Details",[client.Id]),new FormFileCollection(),f.Paul,default);
        var claimed=f.Outbox.ClaimNext(["Email"],Guid.NewGuid())!;
        using(var c=f.Source.OpenConnection())using(var q=new NpgsqlCommand("update studio_outbound_email set lease_until_utc=now()-interval '1 minute' where id=$1",c)){q.Parameters.AddWithValue(claimed.Id);q.ExecuteNonQuery();}
        Assert.Null(f.Outbox.ClaimNext(["Email"],Guid.NewGuid()));
        using var c2=f.Source.OpenConnection();using var q2=new NpgsqlCommand("select status from studio_outbound_email where id=$1",c2);q2.Parameters.AddWithValue(claimed.Id);Assert.Equal("Attention",q2.ExecuteScalar());
    }
    [StudioPostgresFact]
    public async Task UnverifiedSenderRetainsInternalHistoryAndAVisibleRecoverableFailure()
    {
        using var f=await Fixture.Create();var client=f.Book.GetOrCreateExternal("Client","client@outside.test");
        var sent=await f.Router.SendAsync(new(Guid.NewGuid(),null,"Booking","Details",[client.Id]),new FormFileCollection(),f.Paul,default);
        Assert.Equal("Attention",sent.Status);Assert.Equal(0,f.Count("studio_outbound_email"));
        Assert.Single(f.Router.GetDeliveries(sent.ThreadId,f.Paul));f.VerifyPaul();
        var retry=await f.Router.RetryRoutingAsync(sent.MessageId,f.Paul,default);Assert.Equal("Queued",retry.Status);Assert.Equal(1,f.Count("studio_outbound_email"));
        await f.Router.RetryRoutingAsync(sent.MessageId,f.Paul,default);Assert.Equal(1,f.Count("studio_outbound_email"));
    }
    [StudioPostgresFact]
    public async Task InternalMessageCannotReuseARequestIdWithDifferentBody()
    {
        using var f=await Fixture.Create();var tamara=f.Book.GetAll().Single(e=>e.UserName=="tamara");
        var request=new UnifiedSendRequest(Guid.NewGuid(),null,"Handoff","One",[tamara.Id]);
        await f.Router.SendAsync(request,new FormFileCollection(),f.Paul,default);
        await Assert.ThrowsAsync<InvalidOperationException>(()=>f.Router.SendAsync(request with{Body="Two"},new FormFileCollection(),f.Paul,default));
        Assert.Equal(1,f.Count("studio_inapp_messages"));
    }
    [StudioPostgresFact]
    public async Task PersonalInboxKeepsProviderRepliesInOnePrivateThread()
    {
        using var f=await Fixture.Create();
        var paul=f.Book.GetAll().Single(e=>e.UserName=="paul");
        f.Book.Save(paul with { EmailAddress="paul@studio.test", InboxType="Microsoft365", StudioInboxId="paul" });
        var first=new InboundEmail("<first@outside.test>","provider-thread-42","Client","client@outside.test",
            ["paul@studio.test"],[],new Dictionary<string,string>(),"Project details","Initial message",DateTimeOffset.UtcNow,[]);
        var second=first with { MessageId="<second@outside.test>", Body="Follow-up", ReceivedAt=DateTimeOffset.UtcNow.AddMinutes(1) };

        Assert.True((await f.Intake.ReceiveAsync(first,default)).Routed);
        Assert.True((await f.Intake.ReceiveAsync(second,default)).Routed);

        using var c=f.Source.OpenConnection();
        using var q=new NpgsqlCommand("""
            select count(distinct thread_id),count(*)
            from studio_inapp_messages
            where internet_message_id=any($1)
            """,c);
        q.Parameters.AddWithValue(new[] { first.MessageId, second.MessageId });
        using var r=q.ExecuteReader();Assert.True(r.Read());
        Assert.Equal(1L,r.GetInt64(0));
        Assert.Equal(2L,r.GetInt64(1));
    }

    [StudioPostgresFact]
    public async Task SharedIncomingReadIsFirstReaderWinsAndNewRepliesReturnToUnread()
    {
        using var f=await Fixture.Create();
        var db=new StudioDatabase(f.Source);
        var workspace=new WorkspaceStore(db).Create(new("Weddings","weddings@studio.test","weddings",true,1));
        var route=new EmailRouteResult(true,workspace.Id,workspace.Name,workspace.EmailAddress,null);
        var firstEmail=new InboundEmail("<first@outside.test>",null,"Client","client@outside.test",
            ["weddings@studio.test"],[],new Dictionary<string,string>(),"Booking","Initial message",DateTimeOffset.UtcNow,[]);
        var conversation=f.Studio.ReceiveEmail(firstEmail,route).Conversation;
        Guid messageId;
        using(var c=f.Source.OpenConnection())
        using(var q=new NpgsqlCommand("select id from studio_messages where conversation_id=$1 and external_message_id=$2",c))
        {q.Parameters.AddWithValue(conversation.Id);q.Parameters.AddWithValue(firstEmail.MessageId);messageId=(Guid)q.ExecuteScalar()!;}
        var inbox=new StudioUnifiedInbox(db,new WorkspaceAccessService(db),new JobAccessService(db));
        ClaimsPrincipal Reader(string name)=>new(new ClaimsIdentity([
            new Claim("login_name",name),new Claim(ClaimTypes.Name,name),new Claim(ClaimTypes.Role,"Administrator")],"test"));
        var readerA=Reader("staff-a");var readerB=Reader("staff-b");

        Assert.Empty(inbox.Get(f.Other,0,100,null,null).Items);
        Assert.Throws<UnauthorizedAccessException>(()=>inbox.MarkIncomingDisplayed(conversation.Id,messageId,f.Other));
        Assert.True(Assert.Single(inbox.Get(readerA,0,100,null,null).Items).IsUnread);
        Assert.Single(inbox.Get(readerA,0,100,null,null,unreadOnly:true).Items);
        var receipts=await Task.WhenAll(
            Task.Run(()=>inbox.MarkIncomingDisplayed(conversation.Id,messageId,readerA)),
            Task.Run(()=>inbox.MarkIncomingDisplayed(conversation.Id,messageId,readerB)));
        Assert.Equal(receipts[0],receipts[1]);
        Assert.Empty(inbox.Get(readerB,0,100,null,null,unreadOnly:true).Items);
        Assert.False(Assert.Single(inbox.Get(readerB,0,100,null,null).Items).IsUnread);

        var reply=firstEmail with {MessageId="<second@outside.test>",Subject="Re: Booking",Body="A new question",ReceivedAt=DateTimeOffset.UtcNow.AddSeconds(1)};
        f.Studio.ReceiveEmail(reply,route,conversation.Id);
        Assert.Single(inbox.Get(readerB,0,100,null,null,unreadOnly:true).Items);
    }

    [StudioPostgresFact]
    public async Task ConversationPresentationUsesStoredDirectionHeadersAttachmentsAndExplicitJobLinks()
    {
        using var f = await Fixture.Create();
        var database = new StudioDatabase(f.Source);
        var workspace = new WorkspaceStore(database).Create(new("Portraits","portraits@studio.test","portraits",true,1));
        var email = new InboundEmail("<portraits@outside.test>",null,"Nadine","nadine@outside.test",
            ["portraits@studio.test"],[],new Dictionary<string,string> { ["To"] = "portraits@studio.test" },
            "Portrait booking","Can we book Saturday?",DateTimeOffset.UtcNow,
            [new("reference.txt","text/plain",Encoding.UTF8.GetBytes("Reference details"))]);
        var intake = await f.Intake.ReceiveAsync(email,default);
        Assert.True(intake.Routed);
        var original = f.Studio.GetConversation(intake.ConversationId!.Value)!;
        var job = f.Studio.CreateJob(original.Id,new("Portrait booking",null));
        var sameName = new ClaimsPrincipal(new ClaimsIdentity([
            new Claim(ClaimTypes.Name,"Nadine"),new Claim("login_name","staff-nadine") ],"test"));
        f.Studio.AddMessage(original.Id,new("Yes",false),sameName);
        f.Studio.AddMessage(original.Id,new("Ask the photographer",true),sameName);
        var linked = f.Studio.ReceiveInteraction(new(workspace.Id,null,"Nadine","+18765550114","Portrait booking","WhatsApp follow-up","WhatsApp"));
        var unrelated = f.Studio.ReceiveInteraction(new(workspace.Id,null,"Nadine","+18765550114","Another topic","A separate enquiry","WhatsApp"));
        f.Associations.SetJob(linked.Id,job.Id,f.Administrator);

        var result = f.Studio.WithMessagePresentation(f.Studio.GetConversation(original.Id)!);
        Assert.Collection(result.Messages,
            message => { Assert.Equal("Nadine",message.Author); Assert.Equal("Incoming",message.Direction); Assert.Equal("portraits@studio.test",message.OriginalHeaders!["To"]); },
            message => { Assert.Equal("Nadine",message.Author); Assert.Equal("Outgoing",message.Direction); },
            message => Assert.Equal("Internal",message.Visibility));
        var files = new Aegis.Studio.Web.Storage.AttachmentStore(f.HostingEnvironment,f.Configuration,database,f.Storage);
        Assert.Equal(result.Messages[0].Id,Assert.Single(files.GetForConversation(original.Id,includeMessageLinks:true)).MessageId);
        var associated = f.Studio.GetJobConversationIds(job.Id);
        Assert.Equal(2,associated.Count);
        Assert.Contains(original.Id,associated);
        Assert.Contains(linked.Id,associated);
        Assert.DoesNotContain(unrelated.Id,associated);
    }

    private static FormFileCollection Files(string name,string content)
    {
        var stream=new MemoryStream(Encoding.UTF8.GetBytes(content));return [new FormFile(stream,0,stream.Length,"files",name){Headers=new HeaderDictionary(),ContentType="text/plain"}];
    }
    internal sealed class Fixture:IDisposable
    {
        private readonly string schema="studio_messaging_test_"+Guid.NewGuid().ToString("N");
        private readonly string root=Path.Combine(Path.GetTempPath(),"studio-messaging-tests",Guid.NewGuid().ToString("N"));
        private readonly string originalConnection=System.Environment.GetEnvironmentVariable("STUDIO_TEST_POSTGRES")!;
        private ServiceProvider services=null!;
        public StudioEmailIntake Intake {get;private set;}=null!;
        public StudioInquiryAssociations Associations {get;private set;}=null!;
        public StudioStore Studio {get;private set;}=null!;
        public StudioEmailRouting Routing {get;private set;}=null!;
        public NpgsqlDataSource Source {get;private set;}=null!;
        public StudioAddressBook Book {get;private set;}=null!;public StudioUnifiedMessaging Router {get;private set;}=null!;
        public StudioInAppMessageStore Messages {get;private set;}=null!;public StudioMessageAttachmentStore Attachments {get;private set;}=null!;
        public StudioUnifiedInbound Inbound {get;private set;}=null!;public OutboundEmailStore Outbox {get;private set;}=null!;
        public IConfiguration Configuration {get;private set;}=null!;
        public IFileStorage Storage {get;private set;}=null!;
        public IWebHostEnvironment HostingEnvironment => new Environment(root);
        public UnifiedMessagingTests.Directory Directory {get;}=new();
        public ClaimsPrincipal Paul {get;}=User("paul");public ClaimsPrincipal Tamara {get;}=User("tamara");public ClaimsPrincipal Other {get;}=User("other");
        public ClaimsPrincipal Administrator {get;}=new(new ClaimsIdentity([new Claim("login_name","administrator"),new Claim(ClaimTypes.Role,"Administrator")],"test"));
        public static async Task<Fixture> Create(bool interruptAttachment=false)
        {
            var f=new Fixture();
            using(var c=new NpgsqlConnection(f.originalConnection)){await c.OpenAsync();using var q=new NpgsqlCommand($"create schema {f.schema}",c);await q.ExecuteNonQueryAsync();}
            var builder=new NpgsqlDataSourceBuilder(new NpgsqlConnectionStringBuilder(f.originalConnection){SearchPath=f.schema}.ConnectionString);
            builder.UsePhysicalConnectionInitializer(c=>{using var q=new NpgsqlCommand($"set search_path to {f.schema}",c);q.ExecuteNonQuery();},async c=>{using var q=new NpgsqlCommand($"set search_path to {f.schema}",c);await q.ExecuteNonQueryAsync();});
            f.Source=builder.Build();
            var db=new StudioDatabase(f.Source);await db.InitializeAsync();await new StudioFeatureDatabase(f.Source).InitializeAsync();await new StudioMessagingDatabase(f.Source).InitializeAsync();
            using(var c=f.Source.OpenConnection())using(var q=new NpgsqlCommand("""
                create table if not exists studio_clients(id uuid primary key,display_name text not null,email text,phone text,updated_at_utc timestamptz not null default now());
                create table if not exists studio_photographers(user_name text,display_name text,is_active boolean);
                create table if not exists studio_global_operational_roles(id uuid,name text,is_active boolean);
                create table if not exists studio_global_operational_role_members(role_id uuid,user_name text,display_name text,is_active boolean);
                """,c))q.ExecuteNonQuery();
            PermissionTestSchema.Ensure(db);
            var employees=new StudioEmployeeDirectoryStore(db);employees.EnsureSchema();
            var profiles=new UserProfileStore(db);profiles.GetOrCreate(f.Paul);profiles.GetOrCreate(f.Tamara);
            var workspaces=new WorkspaceStore(db);var access=new WorkspaceAccessService(db);var jobs=new JobAccessService(db);
            var studio=new StudioStore(db,workspaces);
            f.Messages=new(db,profiles,access,jobs,studio);
            var config=new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string,string?>{
                ["Messaging:MicrosoftGraph:Email:Enabled"]="true",["Messaging:MicrosoftGraph:Email:SenderUpn"]="router@studio.test"}).Build();
            f.Configuration=config;
            f.Storage=new LocalFileStorage(f.root);
            f.Attachments=new(f.HostingEnvironment,config,db,f.Storage);f.Attachments.EnsureSchema();
            f.Book=new(db,profiles,workspaces,access,jobs,employees);
            f.Router=new(db,f.Book,f.Messages,new(f.Directory,config),profiles,f.Attachments,config,access,jobs);f.Router.EnsureSchema();
            f.Outbox=new(db,workspaces);f.services=new ServiceCollection().AddLogging().AddSignalR().Services.BuildServiceProvider();
            f.Inbound=new(db,f.Book,f.Attachments,config,f.services.GetRequiredService<IHubContext<StudioMessageHub>>(),f.Messages);
            new Aegis.Studio.Web.FrontDesk.StudioClientStore(db).Migrate();
            new Aegis.Studio.Web.WorkspaceJobs.WorkspaceJobStore(db).EnsureSchema();
            f.Associations=new(db,studio,access,jobs);f.Associations.EnsureSchema();
            f.Studio=studio;f.Routing=new(db,new ConfiguredEmailRouter(workspaces));
            f.Intake=new(db,f.Routing,studio,f.Inbound,new(db),new Aegis.Studio.Web.Storage.AttachmentStore(new Environment(f.root),config,db,interruptAttachment?new InterruptStorage(new LocalFileStorage(f.root)):new LocalFileStorage(f.root)),f.Associations);
            // Queue tests do not opt into reminder scheduling.
            using(var c=f.Source.OpenConnection())using(var q=new NpgsqlCommand("create or replace function studio_client_reminder_dispatchable(uuid) returns boolean language sql as 'select false'",c))q.ExecuteNonQuery();
            return f;
        }
        public void VerifyPaul(){var paul=Book.GetAll().Single(e=>e.UserName=="paul");Book.Save(paul with{EmailAddress="paul@studio.test",SenderMailbox="router@studio.test",SenderVerified=true,VerificationEvidence="Fake-provider unit fixture only; no live-tenant claim."});}
        public long Count(string table){using var c=Source.OpenConnection();using var q=new NpgsqlCommand("select count(*) from "+table,c);return (long)q.ExecuteScalar()!;}
        public void Dispose(){services?.Dispose();Source?.Dispose();using var c=new NpgsqlConnection(originalConnection);c.Open();using var q=new NpgsqlCommand($"drop schema if exists {schema} cascade",c);q.ExecuteNonQuery();if(System.IO.Directory.Exists(root))System.IO.Directory.Delete(root,true);}
        private static ClaimsPrincipal User(string name)=>new(new ClaimsIdentity([new Claim("login_name",name),new Claim(ClaimTypes.Name,name),new Claim(ClaimTypes.Email,name+"@studio.test")],"test"));
        private sealed class InterruptStorage(IFileStorage inner):IFileStorage
        {
            private int writes;
            public Task<StoredFile> StoreAsync(StorageWriteRequest request,CancellationToken token=default)
            {if(Interlocked.Increment(ref writes)==2)throw new StorageException("TEST_INTERRUPTED","Simulated interrupted second attachment");return inner.StoreAsync(request,token);}
            public Task<Stream> OpenReadAsync(string key,CancellationToken token=default)=>inner.OpenReadAsync(key,token);
            public Task<StoredFile?> GetMetadataAsync(string key,CancellationToken token=default)=>inner.GetMetadataAsync(key,token);
            public Task<IReadOnlyList<StoredFile>> GetVersionsAsync(string key,CancellationToken token=default)=>inner.GetVersionsAsync(key,token);
            public Task DeleteAsync(string key,CancellationToken token=default)=>inner.DeleteAsync(key,token);
            public Task<StorageHealth> CheckHealthAsync(CancellationToken token=default)=>inner.CheckHealthAsync(token);
        }
        private sealed class Environment(string root):IWebHostEnvironment
        {
            public string EnvironmentName {get;set;}="Test";public string ApplicationName {get;set;}="Aegis.Studio.Web";
            public string WebRootPath {get;set;}=root;public IFileProvider WebRootFileProvider {get;set;}=new NullFileProvider();
            public string ContentRootPath {get;set;}=root;public IFileProvider ContentRootFileProvider {get;set;}=new NullFileProvider();
        }
    }
}


