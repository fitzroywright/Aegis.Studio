using Aegis.Studio.Web.Pos;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;
using Aegis.Studio.Web.FrontDesk;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Scheduling;
using Aegis.Studio.Web.Workflow;
using Npgsql;
namespace Aegis.Studio.Web.Intake;

public static class IntakeSchema
{
    public static void Ensure(StudioDatabase database)
    {
        using var c=database.OpenConnection();using var input=typeof(IntakeSchema).Assembly.GetManifestResourceStream("Aegis.Studio.Web.Intake.IntakeSchema.sql")!;
        using var r=new StreamReader(input);WorkflowStore.Sql(c,null,r.ReadToEnd());
    }
}
internal sealed class PublicSiteConfigurationException(string message) : InvalidOperationException(message);

internal sealed class PublicSiteResponseException(System.Net.HttpStatusCode status, string? code)
    : HttpRequestException("The reference site rejected the request.", null, status)
{
    internal string? Code { get; } = code;
}

public sealed class PublicSiteClient : IDisposable
{
    readonly HttpClient http;readonly Uri root;
    public PublicSiteClient(IConfiguration config,HttpMessageHandler? handler=null)
    {
        ExternalIntegrationIsolation.RequireExternalIntegrations(config);
        if(!Uri.TryCreate(config["PublicSite:BaseUrl"],UriKind.Absolute,out var origin)||origin.Scheme!="https"
            ||origin.UserInfo.Length!=0||origin.PathAndQuery!="/"||origin.Fragment.Length!=0)
            throw new PublicSiteConfigurationException("Configure the reference site API as an HTTPS origin.");
        root=origin;
        string secret=config["PublicSite:IntegrationToken"]??"";
        if(secret.Length<32||secret.Any(char.IsWhiteSpace))
            throw new PublicSiteConfigurationException("Configure the reference site integration credential.");
        http=new HttpClient(handler??new HttpClientHandler{AllowAutoRedirect=false}){BaseAddress=root,Timeout=TimeSpan.FromSeconds(45)};
        http.DefaultRequestHeaders.Authorization=new AuthenticationHeaderValue("Bearer",secret);
    }
    public async Task<JsonElement> Get(string path,CancellationToken ct)
    {using var r=await http.GetAsync(path,ct);r.EnsureSuccessStatusCode();return await r.Content.ReadFromJsonAsync<JsonElement>(cancellationToken:ct);}
    public async Task Post(string path,object data,CancellationToken ct){_ = await PostJson(path,data,ct);}
    public async Task<JsonElement> PostJson(string path,object data,CancellationToken ct)
    {
        using var response=await http.PostAsJsonAsync(path,data,ct);
        if(!response.IsSuccessStatusCode)
        {
            string? code=null;
            if(response.Content.Headers.ContentType?.MediaType=="application/json")
            {
                try
                {
                    var error=await response.Content.ReadFromJsonAsync<JsonElement>(cancellationToken:ct);
                    if(error.ValueKind==JsonValueKind.Object&&error.TryGetProperty("code",out var value)&&value.ValueKind==JsonValueKind.String)
                        code=value.GetString() switch
                        {
                            "preview_media_pending" or "watermark_disabled" or "media_pending" or
                            "gallery_unavailable" or "demo_preview_disabled" or "preview_only" => value.GetString(),
                            _ => null
                        };
                }
                catch(JsonException) { }
            }
            throw new PublicSiteResponseException(response.StatusCode,code);
        }
        return await response.Content.ReadFromJsonAsync<JsonElement>(cancellationToken:ct);
    }
    public async Task<JsonElement> PostJson(string path,object data,string idempotencyKey,CancellationToken ct)
    {using var request=new HttpRequestMessage(HttpMethod.Post,path){Content=JsonContent.Create(data)};request.Headers.Add("Idempotency-Key",idempotencyKey);using var r=await http.SendAsync(request,ct);r.EnsureSuccessStatusCode();return await r.Content.ReadFromJsonAsync<JsonElement>(cancellationToken:ct);}
    public async Task<JsonElement> DeleteJson(string path,CancellationToken ct)
    {using var r=await http.DeleteAsync(path,ct);r.EnsureSuccessStatusCode();return await r.Content.ReadFromJsonAsync<JsonElement>(cancellationToken:ct);}
    public async Task<JsonElement> PutJson(string path,object data,string idempotencyKey,CancellationToken ct)
    {using var request=new HttpRequestMessage(HttpMethod.Put,path){Content=JsonContent.Create(data)};request.Headers.Add("Idempotency-Key",idempotencyKey);using var r=await http.SendAsync(request,ct);r.EnsureSuccessStatusCode();return await r.Content.ReadFromJsonAsync<JsonElement>(cancellationToken:ct);}
    public async Task PutFile(string path,Stream content,string type,CancellationToken ct)
    {using var body=new StreamContent(content);body.Headers.ContentType=new(type);using var r=await http.PutAsync(path,body,ct);r.EnsureSuccessStatusCode();}
    internal async Task<(byte[] Bytes,string? ContentType,string? Sha256)> WhatsAppMedia(Guid id, int limit, CancellationToken token)
    {
        using var response = await http.GetAsync($"/api/v1/whatsapp/media/{id:D}", HttpCompletionOption.ResponseHeadersRead, token);
        response.EnsureSuccessStatusCode();
        if (response.Content.Headers.ContentLength is long length && (length <= 0 || length > limit))
            throw new InvalidDataException("WhatsApp attachment exceeds its allowed size.");
        await using var input = await response.Content.ReadAsStreamAsync(token);
        using var output = new MemoryStream();
        byte[] chunk = new byte[8192];
        int count;
        while ((count = await input.ReadAsync(chunk, token)) > 0)
        {
            if (output.Length + count > limit) throw new InvalidDataException("WhatsApp attachment exceeds its allowed size.");
            output.Write(chunk, 0, count);
        }
        string? sha256 = response.Headers.TryGetValues("X-Content-SHA256", out var hashes) ? hashes.SingleOrDefault() : null;
        return (output.ToArray(), response.Content.Headers.ContentType?.MediaType, sha256);
    }
    public async Task<byte[]> File(Guid id,CancellationToken ct)
    {using var r=await http.GetAsync($"/api/v1/attachments/{id:D}",HttpCompletionOption.ResponseHeadersRead,ct);r.EnsureSuccessStatusCode();if(r.Content.Headers.ContentLength>2_500_000)throw new InvalidOperationException("Attachment exceeds limit.");await using var s=await r.Content.ReadAsStreamAsync(ct);using var m=new MemoryStream();var buffer=new byte[8192];int n;while((n=await s.ReadAsync(buffer,ct))>0){if(m.Length+n>2_500_000)throw new InvalidOperationException("Attachment exceeds limit.");m.Write(buffer,0,n);}return m.ToArray();}
    public void Dispose()=>http.Dispose();
}
public sealed class WebsiteIntakeStore(StudioDatabase database,WorkspaceStore workspaces,IConfiguration configuration)
{
    public static string Text(JsonElement p,string key,string fallback="")=>p.TryGetProperty(key,out var v)&&v.ValueKind==JsonValueKind.String?v.GetString()??fallback:fallback;
    public Guid Import(string source,JsonElement p)
    {
        Guid external=p.GetProperty("id").GetGuid();long revision=p.GetProperty("revision").GetInt64();string reference=Text(p,"intakeReference");
        if(revision<1||!Regex.IsMatch(reference,@"^\d{4}-(?:BK|BE|BR|W)-\d{6}$"))throw new ArgumentException("Invalid website revision or intake reference.");
        using var c=database.OpenConnection();using var tx=c.BeginTransaction();
        WebsiteImportDisposition.Lock(c, tx, source, external);
        if (WebsiteImportDisposition.Exists(c, tx, source, external)) throw new WebsiteImportRejectedException();
        var destination=Text(p,"destination");var w=workspaces.FindByRouteKey(destination)??workspaces.FindByAddress(destination);
        if(Text(p,"kind")=="Booking" && p.TryGetProperty("pricingSnapshot",out var bookingQuote) && bookingQuote.ValueKind==JsonValueKind.Object)
        {
            string sessionId=Text(bookingQuote,"sessionTypeId");
            if(!string.IsNullOrEmpty(sessionId))
            {
                var session=new Bookings.StudioPublicBookingCatalogStore(database).Get().SessionTypes.FirstOrDefault(x=>x.Id==sessionId && x.IsActive && x.IsPublished);
                if(session?.DefaultWorkspaceId is Guid workspaceId)
                    w=workspaces.Get(workspaceId) is {IsEnabled:true} configured?configured:null;
            }
        }
        if(w is null||!w.IsEnabled)w=workspaces.Get(WorkflowRules.UnassignedWorkspaceId)??throw new InvalidOperationException("Unassigned workspace unavailable.");
        var rows=p.GetProperty("roster");IntakeRosterStore.Validate(rows);
        if (p.TryGetProperty("paymentEvents", out var paymentEvents) && paymentEvents.GetArrayLength() > 0)
            AccountingStore.LockRegister(c,tx);
        Guid? conversation=null;long previous=0;
        using(var q=WorkflowStore.Command(c,tx,"select conversation_id,revision from studio_website_imports where source=$1 and external_id=$2",source,external))using(var r=q.ExecuteReader())if(r.Read()){conversation=r.GetGuid(0);previous=r.GetInt64(1);}
        if(previous>=revision)return conversation!.Value;
        string name=Text(p,"clientName"),email=Text(p,"clientEmail"),title=Text(p,"sessionType","Website inquiry"),kind=Text(p,"kind");
        if(string.IsNullOrWhiteSpace(name)||name.Length>200||email.Length>320||title.Length>200||kind is not ("Booking" or "Inquiry"))throw new ArgumentException("Invalid intake details.");
        Guid cv=conversation??Guid.NewGuid();Guid? requestId=null;
        string intakeSource=Text(p,"source") switch {"Web site" or "Website"=>"Website","Workday Mobile"=>"Staff Entry",_=>"Unknown"};
        if(!conversation.HasValue)
        {
            // Exactly one existing client can be linked; importing an inquiry never creates a client.
            WorkflowStore.Sql(c,tx,"""
              insert into studio_conversations(id,workspace_id,subject,contact_name,contact_address,channel,is_closed,created_at_utc,intake_reference,client_id)
              values($1,$2,$3,$4,$5,$8,false,$6,$7,(select case when count(*)=1 then min(id::text)::uuid end from studio_clients where studio_normalize_email(email)=studio_normalize_email($5) and $5<>''))
              """,cv,w.Id,string.IsNullOrWhiteSpace(title)?"Website inquiry":title,name,email,p.GetProperty("createdAtUtc").GetDateTimeOffset(),reference,intakeSource);
            WorkflowStore.Sql(c,tx,"insert into studio_messages(id,conversation_id,author_display_name,author_user_name,visibility,body,created_at_utc,external_message_id) values($1,$2,$3,$4,'External',$5,now(),$6)",Guid.NewGuid(),cv,name,email,Text(p,"notes","Website submission"),"website:"+source+":"+external);
            if(kind=="Booking")
            {
                var start=p.GetProperty("startsAt").GetDateTimeOffset();var end=p.GetProperty("endsAt").GetDateTimeOffset();
                BookingPriceSnapshot? price=null;decimal requiredDeposit=Math.Max(0,configuration.GetValue<decimal?>("PublicSite:RequiredDeposit")??0);
                if(p.TryGetProperty("pricingSnapshot",out var quote)&&quote.ValueKind==JsonValueKind.Object)
                {
                    var requirements=quote.GetProperty("resourceRequirements").EnumerateObject().ToDictionary(x=>x.Name,x=>x.Value.GetInt32(),StringComparer.OrdinalIgnoreCase);
                    price=new BookingPriceSnapshot(Text(quote,"sessionTypeId"),Text(quote,"sessionType"),quote.GetProperty("catalogRevision").GetInt64(),quote.GetProperty("priceMinor").GetInt64(),quote.GetProperty("depositMinor").GetInt64(),Text(quote,"currency"),requirements,
                        quote.TryGetProperty("setupBufferMinutes",out var setup)?setup.GetInt32():0,
                        quote.TryGetProperty("cleanupBufferMinutes",out var cleanup)?cleanup.GetInt32():0,
                        quote.TryGetProperty("tax",out var tax) && tax.ValueKind==JsonValueKind.Object
                            ? tax.Deserialize<Aegis.Studio.Web.Bookings.PublicBookingTax>(JsonSerializerOptions.Web) : null);
                    requiredDeposit=price.DepositMinor/100m;
                }
                string bookingSource=Text(p,"source") switch{"Web site"=>"Web site","Workday Mobile"=>"Workday Mobile",_=>"API"};
                var pending=new PendingBookingRequest(w.Id,name,email,title,DateOnly.FromDateTime(TimeZoneInfo.ConvertTime(start,TimeZoneInfo.FindSystemTimeZoneById(Text(p,"timeZone","America/Jamaica"))).DateTime),requiredDeposit,"JMD",Text(p,"notes"),ConversationId:cv,ExternalBookingId:source+":"+external,StartsAtUtc:start,EndsAtUtc:end,Location:string.IsNullOrWhiteSpace(Text(p,"location"))?Text(p,"locationCode") switch {"BK"=>"Kings Plaza","BE"=>"East Queen Street",_=>""}:Text(p,"location"),ClientPhone:Text(p,"clientPhone"),Destination:destination,BookingSource:bookingSource,PriceSnapshot:price,Source:intakeSource=="Unknown"?null:intakeSource);
                FrontDeskRequestRules.Validate(pending);
                Guid job=FrontDeskBookingRequestStore.CreatePendingJob(c,tx,pending,"Website import",false);
                ExternalBookingResourceHolds.CreateForImportedBooking(c,tx,source+":"+external,job,title,pending.Location,
                    Text(p,"locationCode"),start,end,price?.SetupBufferMinutes??0,price?.CleanupBufferMinutes??0,
                    price?.ResourceRequirements??new Dictionary<string,int>());
                requestId=Guid.NewGuid();WorkflowStore.Sql(c,tx,"insert into studio_frontdesk_requests(id,workspace_id,payload,created_by,job_id) values($1,$2,$3::jsonb,'Website import',$4)",requestId,w.Id,JsonSerializer.Serialize(pending,PublicApi.PublicV1Store.Json),job);
            }
        }
        string? priorRows=WorkflowStore.Scalar(c,tx,"select (payload->'roster')::text from studio_website_imports where source=$1 and external_id=$2",source,external) as string;
        bool rosterChanged=priorRows is null||!JsonElement.DeepEquals(JsonSerializer.Deserialize<JsonElement>(priorRows),rows);
        if(rosterChanged)
        {
            string? editedBy=WorkflowStore.Scalar(c,tx,"select updated_by from studio_intake_rosters where conversation_id=$1",cv) as string;
            if(editedBy is not null && editedBy!="Website")
                WorkflowStore.Sql(c,tx,"insert into studio_intake_roster_conflicts values($1,$2::jsonb,$3,now()) on conflict(conversation_id) do update set rows=$2::jsonb,revision=$3,created_at_utc=now()",cv,rows.GetRawText(),revision);
            else
            {
                WorkflowStore.Sql(c,tx,"insert into studio_intake_rosters(conversation_id,revision,rows,updated_by) values($1,1,$2::jsonb,'Website') on conflict(conversation_id) do update set revision=studio_intake_rosters.revision+1,rows=$2::jsonb,updated_by='Website',updated_at_utc=now()",cv,rows.GetRawText());
                WorkflowStore.Sql(c,tx,"select studio_apply_intake_roster($1)",cv);
            }
        }
        WorkflowStore.Sql(c,tx,"insert into studio_website_imports(source,external_id,revision,conversation_id,request_id,payload) values($1,$2,$3,$4,$5,$6::jsonb) on conflict(source,external_id) do update set revision=$3,payload=$6::jsonb",source,external,revision,cv,requestId,p.GetRawText());
        if(p.TryGetProperty("attachments",out var files))foreach(var f in files.EnumerateArray())
            WorkflowStore.Sql(c,tx,"insert into studio_intake_attachments(id,conversation_id,metadata,state) values($1,$2,$3::jsonb,$4) on conflict(id) do update set metadata=$3::jsonb,state=case when $4<>'Clean' then $4 when studio_intake_attachments.local_attachment_id is not null then studio_intake_attachments.state else $4 end",f.GetProperty("id").GetGuid(),cv,f.GetRawText(),Text(f,"state","Quarantined"));
        WorkflowStore.Sql(c,tx,"update studio_attachments a set storage_status='Quarantined' from studio_intake_attachments i where i.conversation_id=$1 and i.local_attachment_id=a.id and i.state in ('Quarantined','Rejected')",cv);
        if(p.TryGetProperty("paymentEvents",out var events))foreach(var e in events.EnumerateArray())ImportPayment(c,tx,source,cv,e);
        if(!conversation.HasValue)WorkflowStore.Sql(c,tx,"insert into studio_intake_activity(conversation_id) values($1) on conflict do nothing",cv);
        QueueAcknowledgment(c,tx,cv);tx.Commit();return cv;
    }
    static void ImportPayment(NpgsqlConnection c,NpgsqlTransaction tx,string source,Guid cv,JsonElement e)
    {
        var job=WorkflowStore.Scalar(c,tx,"select job_id from studio_conversations where id=$1",cv);if(job is not Guid jobId)throw new ArgumentException("Payment requires a booking job.");
        string id=Text(e,"eventId"),hash=Convert.ToHexString(SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(e.GetRawText()))),kind=Text(e,"kind");
        long amount=e.GetProperty("amountMinor").GetInt64();if(string.IsNullOrWhiteSpace(id)||amount<=0||amount>99_999_999_900||Text(e,"currency")!="JMD"||kind is not ("Deposit" or "Refund" or "Dispute"))throw new ArgumentException("Invalid verified payment event.");
        string provider=Text(e,"provider"),transaction=Text(e,"transactionReference");
        if(string.IsNullOrWhiteSpace(provider)||string.IsNullOrWhiteSpace(transaction))throw new ArgumentException("Provider and transaction reference required.");
        WorkflowStore.Sql(c,tx,"select pg_advisory_xact_lock(hashtextextended($1,0))","external-payment:"+provider+":"+transaction);
        var same=WorkflowStore.Scalar(c,tx,"select payload::text from studio_external_payment_events where source=$1 and payload->>'provider'=$2 and payload->>'transactionReference'=$3 and payload->>'kind'=$4",source,provider,transaction,kind) as string;
        if(same is not null)
        {
            var recorded=JsonSerializer.Deserialize<JsonElement>(same);
            if(recorded.GetProperty("amountMinor").GetInt64()!=amount||Text(recorded,"currency")!="JMD")throw new ArgumentException("Provider transaction conflicts with a previous financial event.");
            var originalJob=WorkflowStore.Scalar(c,tx,"select job_id from studio_external_payment_events where source=$1 and payload->>'provider'=$2 and payload->>'transactionReference'=$3 and payload->>'kind'=$4",source,provider,transaction,kind);
            if(originalJob is not Guid priorJob||priorJob!=jobId)throw new ArgumentException("Transaction already belongs to different work.");
            return;
        }
        var old=WorkflowStore.Scalar(c,tx,"select fingerprint from studio_external_payment_events where source=$1 and event_id=$2",source,id) as string;
        if(old is not null){if(old!=hash)throw new ArgumentException("Payment event identity conflict.");return;}
        if (kind == "Deposit")
        {
            WorkflowStore.Scalar(c, tx, "select id from studio_jobs where id=$1 for update", jobId);
            var summary = JobPaymentSummary.Read(c, tx, jobId);
            var outstanding = summary.Balance ?? summary.DepositOutstanding ?? 0m;
            if (summary.Status is "Cancelled" or "Archived" || amount / 100m > outstanding)
                throw new ArgumentException("Verified deposit exceeds the remaining recorded booking obligation.");
        }
        WorkflowStore.Sql(c,tx,"insert into studio_external_payment_events values($1,$2,$3,$4,$5::jsonb,now())",source,id,hash,jobId,e.GetRawText());
        if (AccountingStore.Same(provider, "Cash")) throw new ArgumentException("Record cash at a studio register.");
        var eventId = Guid.NewGuid();
        AccountingStore.PostEntry(c,tx,eventId,null,eventId,jobId,
            kind == "Deposit" ? "Deposit" : "DepositReversal", AccountingStore.ExternalTender(provider),
            kind == "Deposit" ? amount/100m : -amount/100m, "Verified website payment", kind, transaction);
        WorkflowStore.Sql(c,tx,"insert into studio_financial_events(id,job_id,kind,amount,note,recorded_by,created_at_utc) values($1,$2,$3,$4,$5,'Verified website payment',now())",eventId,jobId,kind=="Dispute"?"Reversal":kind,kind=="Deposit"?amount/100m:-amount/100m,Text(e,"provider")+" / "+Text(e,"transactionReference"));
        if(kind=="Deposit")WorkflowStore.Sql(c,tx,"insert into studio_frontdesk_deposits(id,request_id,amount,currency,provider,reference,recorded_by) select $1,r.id,$2,'JMD',$3,$4,'Verified website payment' from studio_frontdesk_requests r where r.job_id=$5 on conflict(provider,reference) do nothing",Guid.NewGuid(),amount/100m,source+":"+Text(e,"provider"),id,jobId);
    }
    public Guid ImportGalleryAccessRequest(string source,JsonElement p)
    {
        Guid external=p.GetProperty("id").GetGuid();
        string name=Text(p,"clientName"),email=Text(p,"clientEmail"),phone=Text(p,"telephone"),booking=Text(p,"bookingReference"),notes=Text(p,"notes");
        if(string.IsNullOrWhiteSpace(name)||name.Length>200||!System.Net.Mail.MailAddress.TryCreate(email,out _)||email.Length>320||
           (!string.IsNullOrWhiteSpace(phone)&&!System.Text.RegularExpressions.Regex.IsMatch(phone,@"^\+?[0-9 ()-]{7,30}$"))||
           booking.Length>40||notes.Length>2000)
            throw new ArgumentException("Invalid gallery request contact information.");
        using var c=database.OpenConnection();using var tx=c.BeginTransaction();
        WorkflowStore.Sql(c,tx,"select pg_advisory_xact_lock(hashtextextended($1,0))","website-gallery-access:"+source+":"+external);
        if(WorkflowStore.Scalar(c,tx,"select conversation_id from studio_website_gallery_access_requests where source=$1 and external_id=$2",source,external) is Guid prior)
        {tx.Commit();return prior;}
        // Contact information is a staff matching hint, not identity verification.
        // Do not populate client_id automatically even when one record matches.
        Guid conversation=Guid.NewGuid();
        var subject=string.IsNullOrWhiteSpace(booking)?"Client gallery request":"Client gallery request — "+booking;
        string body="Client requested a photograph gallery.\nEmail: "+email+"\nTelephone: "+(string.IsNullOrWhiteSpace(phone)?"Not supplied (legacy request)":phone);
        if(!string.IsNullOrWhiteSpace(booking))body+="\nBooking reference: "+booking;
        if(!string.IsNullOrWhiteSpace(notes))body+="\nClient note: "+notes;
        body+="\nClient identity and Job must be verified by Front Desk before publication.";
        WorkflowStore.Sql(c,tx,"""
          insert into studio_conversations(id,workspace_id,subject,contact_name,contact_address,channel,is_closed,created_at_utc)
          values($1,$2,$3,$4,$5,'Website Gallery',false,$6)
          """,conversation,WorkflowRules.UnassignedWorkspaceId,subject,name,email,p.GetProperty("createdAtUtc").GetDateTimeOffset());
        WorkflowStore.Sql(c,tx,"insert into studio_messages(id,conversation_id,author_display_name,author_user_name,visibility,body,created_at_utc,external_message_id) values($1,$2,$3,$4,'External',$5,$6,$7)",
            Guid.NewGuid(),conversation,name,email,body,p.GetProperty("createdAtUtc").GetDateTimeOffset(),"gallery-access:"+source+":"+external);
        WorkflowStore.Sql(c,tx,"insert into studio_website_gallery_access_requests(source,external_id,client_id,gallery_id,conversation_id,payload,resolution_status) values($1,$2,null,null,$3,$4::jsonb,'Unidentified')",
            source,external,conversation,p.GetRawText());
        WorkflowStore.Sql(c,tx,"insert into studio_intake_activity(conversation_id) values($1) on conflict do nothing",conversation);
        tx.Commit();return conversation;
    }
    public static void QueueAcknowledgment(NpgsqlConnection c,NpgsqlTransaction tx,Guid cv)
    {
        WorkflowStore.Sql(c,tx,"""
          insert into studio_outbound_email(id,conversation_id,from_address,to_address,subject,body,status,kind,created_at_utc)
          select gen_random_uuid(),v.id,w.email_address,v.contact_address,'Received — '||v.intake_reference,
          'Hello '||v.contact_name||E',\n\nReceived — awaiting review. Reference: '||v.intake_reference||E'\nRequest: '||v.subject||E'\nOur Front Desk team will review your request and contact you. Receipt does not confirm availability, payment or booking.',
          'Pending','Acknowledgement',now() from studio_conversations v join studio_workspaces w on w.id=v.workspace_id
          where v.id=$1 and v.contact_address like '%@%' and nullif(w.email_address,'') is not null
          and not exists(select 1 from studio_outbound_email e where e.conversation_id=v.id and e.kind='Acknowledgement')
          """,cv);
    }
}
public sealed class WebsiteIntakeWorker(StudioDatabase database,WorkspaceStore workspaces,IConfiguration configuration,ILogger<WebsiteIntakeWorker> logger,Storage.AttachmentStore attachments,Notifications.NotificationService notifications):BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken ct)
    {
        if(!configuration.GetValue<bool>("PublicSite:PollingEnabled")){logger.LogInformation("Website intake polling disabled by configuration.");return;}
        logger.LogInformation("Website intake polling worker started.");
        using var site=new PublicSiteClient(configuration);string source=new Uri(configuration["PublicSite:BaseUrl"]!).GetLeftPart(UriPartial.Authority);
        DateTimeOffset nextReconciliation=DateTimeOffset.MinValue;
        while(!ct.IsCancellationRequested)
        {
            try
            {
                using var c=database.OpenConnection();
                using var gate=WorkflowStore.Command(c,null,"select pg_try_advisory_lock(hashtextextended($1,0))","public-site-poll:"+source);
                bool lockAcquired=(bool)gate.ExecuteScalar()!;
                if(!lockAcquired)logger.LogWarning("Website intake polling skipped: database advisory lock is held for source {Source}.",source);
                if(lockAcquired)try
                {
                    await WebsiteImportDisposition.SyncAsync(c, site, source, logger, ct);
                    string cursor=WorkflowStore.Scalar(c,null,"select cursor from studio_website_cursor where source=$1",source) as string??"";
                    var feed=await site.Get("/api/v1/changes?cursor="+Uri.EscapeDataString(cursor),ct);
                    bool cycleSucceeded=true;
                    var feedItems=feed.GetProperty("items").EnumerateArray().ToArray();
                    var recovered=new List<JsonElement>();
                    if(!string.IsNullOrEmpty(cursor)&&DateTimeOffset.UtcNow>=nextReconciliation)
                    {
                        nextReconciliation=DateTimeOffset.UtcNow.AddMinutes(10);
                        string historyCursor="";
                        for(int page=0;page<10;page++)
                        {
                            var history=await site.Get("/api/v1/changes?cursor="+Uri.EscapeDataString(historyCursor),ct);
                            var historyItems=history.GetProperty("items").EnumerateArray().ToArray();
                            foreach(var item in historyItems)
                            {
                                Guid id=item.GetProperty("id").GetGuid();
                                long revision=item.GetProperty("revision").GetInt64();
                                if (WebsiteImportDisposition.Exists(c, null, source, id)) continue;
                                var stored=WorkflowStore.Scalar(c,null,"select revision from studio_website_imports where source=$1 and external_id=$2",source,id);
                                if(stored is null||stored is DBNull||Convert.ToInt64(stored)<revision)recovered.Add(item);
                            }
                            string next=history.GetProperty("nextCursor").GetString()??"";
                            if(historyItems.Length==0||next==historyCursor)break;
                            historyCursor=next;
                            if(page==9)logger.LogWarning("Website intake reconciliation reached 10-page limit; later history will be checked on next pass.");
                        }
                        logger.LogInformation("Website intake reconciliation completed. RecoverableItemCount={RecoverableItemCount}.",recovered.Count);
                    }
                    logger.LogInformation("Website intake feed fetched. Source={Source} ItemCount={ItemCount} CursorPresent={CursorPresent}.",source,feedItems.Length,!string.IsNullOrEmpty(cursor));
                    var importer=new WebsiteIntakeStore(database,workspaces,configuration);
                    try
                    {
                        var galleryRequests=await site.Get("/api/v1/gallery-access-requests?limit=100",ct);
                        foreach(var request in galleryRequests.GetProperty("items").EnumerateArray())
                        {
                            try
                            {
                                Guid conversation=importer.ImportGalleryAccessRequest(source,request);
                                Guid external=request.GetProperty("id").GetGuid();
                                await site.Post($"/api/v1/gallery-access-requests/{external:D}/ack",new{},ct);
                                logger.LogInformation("Gallery access request imported to Front Desk. ConversationId={ConversationId} RequestId={RequestId}",conversation,external);
                            }
                            catch(Exception ex)when(ex is not OperationCanceledException)
                            {
                                cycleSucceeded=false;
                                logger.LogError("Gallery access request held for retry. RequestId={RequestId} ErrorType={ErrorType}",request.GetProperty("id"),ex.GetType().Name);
                            }
                        }
                    }
                    catch(OperationCanceledException)when(ct.IsCancellationRequested){throw;}
                    catch(Exception ex){cycleSucceeded=false;logger.LogWarning("Gallery access request polling failed; existing intake polling will continue. ErrorType={ErrorType}",ex.GetType().Name);}
                    var retries=new List<JsonElement>();
                    using(var q=WorkflowStore.Command(c,null,"select payload::text from studio_website_import_errors where source=$1 and payload is not null and not exists (select 1 from studio_website_import_rejections r where r.source=studio_website_import_errors.source and r.external_id=studio_website_import_errors.external_id) order by updated_at_utc limit 25",source))using(var r=q.ExecuteReader())while(r.Read())retries.Add(JsonSerializer.Deserialize<JsonElement>(r.GetString(0)));
                    var batch=retries.Concat(feedItems).Concat(recovered).GroupBy(p=>p.GetProperty("id").GetGuid()).Select(g=>g.OrderByDescending(p=>p.GetProperty("revision").GetInt64()).First()).ToArray();
                    if(retries.Count>0)logger.LogInformation("Website intake retries loaded. RetryCount={RetryCount} BatchCount={BatchCount}.",retries.Count,batch.Length);
                    foreach(var p in batch)
                    {
                      try
                      {
                        if (WebsiteImportDisposition.Exists(c, null, source, p.GetProperty("id").GetGuid())) continue;
                        Guid cv=importer.Import(source,p);
                        // Only approved API IDs are fetched; unavailable files do not prevent metadata import.
                        await site.Post($"/api/v1/intakes/{p.GetProperty("id").GetGuid():D}/ack",new{revision=p.GetProperty("revision").GetInt64()},ct);
                        logger.LogInformation("Website intake imported. ConversationId={ConversationId} Reference={IntakeReference} Revision={Revision}",cv,WebsiteIntakeStore.Text(p,"intakeReference"),p.GetProperty("revision").GetInt64());
                        WorkflowStore.Sql(c,null,"delete from studio_website_import_errors where source=$1 and external_id=$2",source,p.GetProperty("id").GetGuid());
                      }
                      catch (WebsiteImportRejectedException)
                      {
                        // A staff action won the per-event lock after this batch was loaded.
                      }
                      catch(Exception ex)when(ex is not OperationCanceledException)
                      {
                        WebsiteImportDisposition.RecordFailure(c, source, p.GetProperty("id").GetGuid(),
                            p.GetProperty("revision").GetInt64(), ex.GetType().Name, p.GetRawText());
                        cycleSucceeded=false;
                        logger.LogError(ex,"Website intake held for retry. ExternalId={ExternalId} Revision={Revision} ErrorType={ErrorType}",p.GetProperty("id"),p.GetProperty("revision"),ex.GetType().Name);
                      }
                    }
                    WorkflowStore.Sql(c,null,"insert into studio_website_cursor values($1,$2) on conflict(source) do update set cursor=$2",source,feed.GetProperty("nextCursor").GetString()!);
                    var pendingFiles=new List<(Guid Cv,JsonElement Metadata)>();
                    using(var q=WorkflowStore.Command(c,null,"select a.conversation_id,a.metadata::text from studio_intake_attachments a join studio_website_imports i on i.conversation_id=a.conversation_id where i.source=$1 and (a.local_attachment_id is null or a.state<>'Imported') and a.metadata->>'state'='Clean' limit 50",source))using(var r=q.ExecuteReader())while(r.Read())pendingFiles.Add((r.GetGuid(0),JsonSerializer.Deserialize<JsonElement>(r.GetString(1))));
                    foreach(var f in pendingFiles)await ImportFile(site,c,f.Cv,f.Metadata,source,ct);
                    var activities=new List<Guid>();using(var q=WorkflowStore.Command(c,null,"select conversation_id from studio_intake_activity where not published order by created_at_utc limit 100"))using(var r=q.ExecuteReader())while(r.Read())activities.Add(r.GetGuid(0));
                    foreach(var cv in activities){notifications.PublishToAll("WorkspaceMessage","New website intake","A new website inquiry or booking is ready for review.","Conversation",cv.ToString("D"));WorkflowStore.Sql(c,null,"update studio_intake_activity set published=true where conversation_id=$1",cv);}
                    var statuses=new List<(Guid External,long Revision,string Booking,string Ack)>();
                    using(var q=WorkflowStore.Command(c,null,"select i.external_id,i.revision,coalesce(j.status,'Inquiry'),coalesce(e.status,'NotQueued') from studio_website_imports i join studio_conversations v on v.id=i.conversation_id left join studio_jobs j on j.id=v.job_id left join lateral(select status from studio_outbound_email where conversation_id=v.id and kind='Acknowledgement' order by created_at_utc limit 1)e on true where i.source=$1 and coalesce(i.last_status,'')<>coalesce(j.status,'Inquiry')||'|'||coalesce(e.status,'NotQueued') order by i.external_id limit 50",source))using(var r=q.ExecuteReader())while(r.Read())statuses.Add((r.GetGuid(0),r.GetInt64(1),r.GetString(2),r.GetString(3)));
                    foreach(var s in statuses)
                    {
                        await site.Post($"/api/v1/intakes/{s.External:D}/ack",new{revision=s.Revision,bookingStatus=s.Booking,reviewStatus=s.Booking is "Pending" or "Inquiry"?"AwaitingReview":s.Booking,acknowledgmentStatus=s.Ack},ct);
                        WorkflowStore.Sql(c,null,"update studio_website_imports set last_status=$3 where source=$1 and external_id=$2",source,s.External,s.Booking+"|"+s.Ack);
                    }
                    var incomplete=WorkflowStore.Scalar(c,null,"select exists(select 1 from studio_website_import_errors where source=$1) or exists(select 1 from studio_intake_attachments a join studio_website_imports i on i.conversation_id=a.conversation_id where i.source=$1 and a.metadata->>'state'='Clean' and (a.local_attachment_id is null or a.state<>'Imported'))",source);
                    if(cycleSucceeded && incomplete is false)PublicSiteSyncStatus.RecordSuccess(database,configuration,"Website intake");
                }finally{WorkflowStore.Sql(c,null,"select pg_advisory_unlock(hashtextextended($1,0))","public-site-poll:"+source);}
            }
            catch(OperationCanceledException)when(ct.IsCancellationRequested){break;}
            catch(Exception ex){logger.LogError(ex,"Website polling cycle incomplete; durable retry state retained. ErrorType={ErrorType}",ex.GetType().Name);}
            try{await Task.Delay(TimeSpan.FromSeconds(60),ct);}catch(OperationCanceledException)when(ct.IsCancellationRequested){break;}
        }
    }
    async Task ImportFile(PublicSiteClient site,NpgsqlConnection c,Guid cv,JsonElement f,string source,CancellationToken ct)
    {
        Guid id=f.GetProperty("id").GetGuid();
        try
        {
            var bytes=await site.File(id,ct);
            if(!Convert.ToHexString(SHA256.HashData(bytes)).Equals(WebsiteIntakeStore.Text(f,"sha256"),StringComparison.OrdinalIgnoreCase))throw new InvalidOperationException("Attachment hash mismatch.");
            string name=WebsiteIntakeStore.Text(f,"fileName"),type=WebsiteIntakeStore.Text(f,"contentType");
            if(!await WebsiteAttachmentSafety.Scan(bytes,type,name,configuration,ct)){WorkflowStore.Sql(c,null,"update studio_intake_attachments set state='Quarantined' where id=$1",id);return;}
            var saved=await attachments.AddBytesAsync(cv,name,type,bytes,"External","Website",ct,"website:"+source+":"+id);
            WorkflowStore.Sql(c,null,"update studio_attachments set storage_status='Stored' where id=$1",saved.Id);
            WorkflowStore.Sql(c,null,"update studio_intake_attachments set local_attachment_id=$2,state='Imported' where id=$1",id,saved.Id);
        }
        catch(Exception ex)when(ex is not OperationCanceledException)
        {logger.LogWarning("Website attachment held for retry. AttachmentId={AttachmentId} ErrorType={ErrorType}",id,ex.GetType().Name);WorkflowStore.Sql(c,null,"update studio_intake_attachments set state='ImportFailed' where id=$1",id);}
    }

}


