using Aegis.Studio.Web.Email;
using Aegis.Studio.Web.Storage;
using System.Security.Claims;
using System.Text.Json;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.SignalR;
using Npgsql;
using static Aegis.Studio.Web.Messaging.StudioUnifiedMessaging;

namespace Aegis.Studio.Web.Messaging;

public sealed record StudioInboxThread(Guid Id, string ScopeType, Guid? ScopeId, string Title, string Kind);
public sealed record StudioInboxRow(StudioInboxThread Thread, StudioInAppMessage Message, bool IsUnread=false, string? FirstReader=null, DateTimeOffset? FirstReadAtUtc=null, bool IsSystemMessage=false);
public sealed record StudioSharedReadReceipt(string ReaderUserName, DateTimeOffset ReadAtUtc);
public sealed record InboxWorkspace(Guid Id,string Name,long Unread);
public sealed record StudioInboxPage(IReadOnlyList<StudioInboxRow> Items, long Total, int Offset, int Limit);
public sealed record StudioMessageAttentionItem(Guid ConversationId, string Kind, string Title, string Recipient,
    string Summary, string NextStep, bool RequiresSupport);
public sealed record StudioMessageAttentionPage(IReadOnlyList<StudioMessageAttentionItem> Items, bool HasMore);
public sealed record StudioMessageAttentionGuidance(string Summary, string NextStep, bool RequiresSupport);

public static class StudioMessageAttentionRules
{
    public static StudioMessageAttentionGuidance Describe(string status, string? detail, string transport)
    {
        if (detail?.StartsWith("ProviderOutcomeUncertain", StringComparison.Ordinal) == true)
            return new("Delivery could not be confirmed.", "Ask support to confirm delivery before sending again.", true);
        if (transport == "Routing" || status == "Attention")
            return new("Your reply is held for review.", "Open the conversation. Support must resolve the delivery hold before you resend.", true);
        return new("Your reply was not delivered.", "Open the conversation to check the recipient and review the delivery before retrying.", false);
    }
}

public sealed record CreateMessagingContact(string DisplayName, string EmailAddress);
public sealed record RetryStudioDelivery(bool ReconciledNotSent = false);

public sealed class StudioUnifiedInbox(StudioDatabase database, WorkspaceAccessService workspaceAccess, JobAccessService jobAccess)
{
    public StudioMessageAttentionPage GetAttention(ClaimsPrincipal user)
    {
        string current = CurrentUser(user);
        Guid[] workspaces = workspaceAccess.GetAccessibleWorkspaceIds(user)
            .Where(id => workspaceAccess.HasPermission(user, id, "View")).ToArray();
        var permissions = jobAccess.GetPermissionMap(user);
        Guid[] jobs = permissions.Where(p => p.Value.ViewJob).Select(p => p.Key).ToArray();
        Guid[] conversations = permissions.Where(p => p.Value.ViewConversation).Select(p => p.Key).ToArray();
        using var c = database.OpenConnection();
        using var q = new NpgsqlCommand("""
            with visible_threads as (
                select t.id,t.title from studio_message_threads t
                where (t.scope_type='Direct' and exists(
                    select 1 from studio_message_thread_members tm
                    where tm.thread_id=t.id and lower(tm.user_name)=lower($1)))
                   or (t.scope_type='Workspace' and t.scope_id=any($2))
                   or (t.scope_type='Job' and t.scope_id=any($3))
            ), attention as (
                select t.id as conversation_id,'Thread'::text as kind,t.title,d.recipient,
                       coalesce(e.status,d.status) as status,coalesce(e.last_error,d.detail) as detail,
                       d.transport,m.created_at_utc
                from studio_message_deliveries d
                join studio_inapp_messages m on m.id=d.message_id
                join visible_threads t on t.id=m.thread_id
                left join studio_outbound_email e on e.studio_message_id=m.id
                    and lower(e.to_address)=lower(d.recipient) and d.transport='Email'
                where lower(m.sender_user_name)=lower($1)
                  and coalesce(e.status,d.status) in ('Failed','Attention')
                union all
                select c.id,'Conversation',c.subject,e.to_address,e.status,e.last_error,
                       e.delivery_channel,e.created_at_utc
                from studio_outbound_email e
                join studio_conversations c on c.id=e.conversation_id
                where lower(e.sent_by_user_name)=lower($1) and e.status in ('Failed','Attention')
                  and (c.workspace_id=any($2) or c.job_id=any($4))
            )
            select conversation_id,kind,title,recipient,status,detail,transport
            from attention order by created_at_utc desc,conversation_id,recipient limit 51
            """, c);
        Add(q, current, workspaces, jobs, conversations);
        using var r = q.ExecuteReader();
        List<StudioMessageAttentionItem> rows = [];
        while (r.Read())
        {
            var guidance = StudioMessageAttentionRules.Describe(r.GetString(4), r.IsDBNull(5) ? null : r.GetString(5), r.GetString(6));
            // Routing ledger recipients can be internal destination IDs, not contact addresses.
            string recipient = r.GetString(6) == "Routing" ? "" : r.GetString(3);
            rows.Add(new(r.GetGuid(0), r.GetString(1), r.GetString(2), recipient,
                guidance.Summary, guidance.NextStep, guidance.RequiresSupport));
        }
        return new(rows.Take(50).ToArray(), rows.Count > 50);
    }

    private Guid[] VisibleWorkspaces(ClaimsPrincipal user) =>
        workspaceAccess.GetAccessibleWorkspaceIds(user).Where(id=>workspaceAccess.HasPermission(user,id,"View")).ToArray();

    public IReadOnlyList<InboxWorkspace> ListWorkspaceFilters(ClaimsPrincipal user)
    {
        using var c=database.OpenConnection();
        using var q=new NpgsqlCommand("""
            with unread as (
                select t.scope_id as workspace_id
                from studio_message_threads t join studio_inapp_messages m on m.thread_id=t.id
                left join studio_message_reads r on r.thread_id=t.id and lower(r.user_name)=lower($1)
                where t.scope_type='Workspace' and t.scope_id=any($2)
                  and lower(m.sender_user_name)<>lower($1)
                  and m.created_at_utc>coalesce(r.last_read_at_utc,'epoch'::timestamptz)
                union all
                select c.workspace_id
                from studio_conversations c join studio_messages m on m.conversation_id=c.id
                left join studio_shared_message_reads r on r.message_id=m.id
                where c.job_id is null and c.workspace_id=any($2)
                  and m.external_message_id is not null and r.message_id is null
            )
            select w.id,w.name,count(u.workspace_id)
            from studio_workspaces w left join unread u on u.workspace_id=w.id
            where w.id=any($2) and w.id<>$3 and w.is_enabled
            group by w.id,w.name order by lower(w.name),w.id
            """,c);
        Add(q,CurrentUser(user),VisibleWorkspaces(user),Workflow.WorkflowRules.UnassignedWorkspaceId);
        using var reader=q.ExecuteReader();
        List<InboxWorkspace> rows=[];
        while(reader.Read())rows.Add(new(reader.GetGuid(0),reader.GetString(1),reader.GetInt64(2)));
        return rows;
    }

    public StudioInboxPage Get(ClaimsPrincipal user, int offset, int limit, string? query, Guid? jobId, bool unreadOnly=false, string? mailbox=null)
    {
        offset=Math.Max(0,offset);limit=Math.Clamp(limit,1,200);
        string current=CurrentUser(user);
        Guid[] workspaces=VisibleWorkspaces(user);
        var permissions=jobAccess.GetPermissionMap(user);
        Guid[] jobs=permissions.Where(p=>p.Value.ViewJob).Select(p=>p.Key).ToArray();
        Guid[] conversations=permissions.Where(p=>p.Value.ViewConversation).Select(p=>p.Key).ToArray();
        using var c=database.OpenConnection();using var q=new NpgsqlCommand("""
            with inbox as (
                select m.id,m.thread_id,m.sender_user_name,m.body,m.created_at_utc,m.subject,m.recipient_addresses,m.internet_message_id,
                       t.scope_type,t.scope_id,t.title,'Thread'::text as kind,
                       (m.created_at_utc>coalesce(read_state.last_read_at_utc,'epoch'::timestamptz)
                           and lower(m.sender_user_name)<>lower($1)) as is_unread,
                       null::text as first_reader,null::timestamptz as first_read_at
                from studio_inapp_messages m join studio_message_threads t on t.id=m.thread_id
                left join studio_message_reads read_state on read_state.thread_id=t.id and lower(read_state.user_name)=lower($1)
                where (t.scope_type='Direct' and exists(select 1 from studio_message_thread_members tm where tm.thread_id=t.id and lower(tm.user_name)=lower($1)))
                   or (t.scope_type='Workspace' and t.scope_id=any($2)) or (t.scope_type='Job' and t.scope_id=any($3))
                union all
                select m.id,c.id,coalesce(m.author_user_name,m.author_display_name),m.body,m.created_at_utc,c.subject,
                       array[c.contact_address],m.external_message_id,case when c.job_id is null then 'Workspace' else 'Job' end,
                       coalesce(c.job_id,c.workspace_id),coalesce(j.title,c.subject),'Conversation',
                       (m.external_message_id is not null and shared_read.message_id is null) as is_unread,
                       shared_read.reader_user_name as first_reader,shared_read.read_at_utc as first_read_at
                from studio_messages m join studio_conversations c on c.id=m.conversation_id left join studio_jobs j on j.id=c.job_id
                left join studio_shared_message_reads shared_read on shared_read.message_id=m.id
                where (c.job_id is null and c.workspace_id=any($2)) or c.job_id=any($4)
            )
            select i.id,i.thread_id,i.sender_user_name,
                   case when s.classification->>'subtype'='Verification' then '' else i.body end,
                   i.created_at_utc,case when s.classification->>'subtype'='Verification' then 'Verification message' else coalesce(r.original_subject,i.subject) end,
                   i.recipient_addresses,i.internet_message_id,i.scope_type,i.scope_id,
                   case when s.classification->>'subtype'='Verification' and i.kind='Conversation' then 'Verification message' else i.title end,i.kind,i.is_unread,i.first_reader,i.first_read_at,
                   count(*) over(),s.classification is not null
            from inbox i left join studio_system_message_classifications s on s.message_id=i.id
            left join studio_email_intake_receipts r on i.kind='Conversation' and s.classification is not null and r.external_message_id=i.internet_message_id
            where ($5::uuid is null or (scope_type='Job' and scope_id=$5))
              and ($6='' or strpos(lower(case when s.classification->>'subtype'='Verification' then 'verification message '||sender_user_name
                    else coalesce(r.original_subject,subject)||' '||body||' '||sender_user_name||' '||title||' '||array_to_string(recipient_addresses,' ') end
                    || case when s.classification is not null then ' system message' else '' end),$6)>0)
              and (not $9::boolean or is_unread)
              and case $10::text
                    when 'all' then true
                    when 'mine' then scope_type='Direct' and lower(sender_user_name)<>lower($1)
                    when 'workspace' then scope_type='Workspace' and scope_id<>$11
                    when 'unassigned' then scope_type='Workspace' and scope_id=$11
                    else scope_type='Workspace' and scope_id<>$11 and $10=('workspace:'||scope_id::text)
                  end
            order by i.created_at_utc desc,i.id desc limit $7 offset $8
            """,c);
        Add(q,current,workspaces,jobs,conversations,jobId,query?.Trim().ToLowerInvariant()??"",limit,offset,unreadOnly,mailbox??"all",Workflow.WorkflowRules.UnassignedWorkspaceId);
        using var r=q.ExecuteReader();List<StudioInboxRow> rows=[];long total=0;
        while(r.Read())
        {
            rows.Add(new(new(r.GetGuid(1),r.GetString(8),r.IsDBNull(9)?null:r.GetGuid(9),r.GetString(10),r.GetString(11)),
                new(r.GetGuid(0),r.GetGuid(1),r.GetString(2),r.GetString(3),r.GetFieldValue<DateTimeOffset>(4),r.GetString(5),r.GetFieldValue<string[]>(6),r.IsDBNull(7)?null:r.GetString(7)),
                r.GetBoolean(12),r.IsDBNull(13)?null:r.GetString(13),r.IsDBNull(14)?null:r.GetFieldValue<DateTimeOffset>(14),r.GetBoolean(16)));total=r.GetInt64(15);
        }
        return new(rows,total,offset,limit);
    }
    public StudioSharedReadReceipt MarkIncomingDisplayed(Guid conversationId, Guid messageId, ClaimsPrincipal user)
    {
        string current=CurrentUser(user);
        using var c=database.OpenConnection();
        using(var find=new NpgsqlCommand("""
            select c.workspace_id,c.job_id,m.external_message_id
            from studio_messages m join studio_conversations c on c.id=m.conversation_id
            where m.id=$1 and c.id=$2
            """,c))
        {
            Add(find,messageId,conversationId);using var r=find.ExecuteReader();
            if(!r.Read())throw new KeyNotFoundException();
            Guid workspace=r.GetGuid(0);Guid? job=r.IsDBNull(1)?null:r.GetGuid(1);
            bool incoming=!r.IsDBNull(2)&&!string.IsNullOrWhiteSpace(r.GetString(2));r.Close();
            if(!incoming)throw new KeyNotFoundException();
            if(job.HasValue)
            {
                if(!jobAccess.HasPermission(user,job.Value,"ViewConversation"))throw new UnauthorizedAccessException();
            }
            else if(!workspaceAccess.HasPermission(user,workspace,"View"))throw new UnauthorizedAccessException();
        }
        using(var insert=new NpgsqlCommand("""
            insert into studio_shared_message_reads(message_id,reader_user_name,read_at_utc)
            values($1,$2,now()) on conflict(message_id) do nothing
            """,c)){Add(insert,messageId,current);insert.ExecuteNonQuery();}
        using var read=new NpgsqlCommand("select reader_user_name,read_at_utc from studio_shared_message_reads where message_id=$1",c);
        Add(read,messageId);using var state=read.ExecuteReader();state.Read();
        return new(state.GetString(0),state.GetFieldValue<DateTimeOffset>(1));
    }

}

public static class StudioUnifiedMessagingEndpoints
{
    private static readonly JsonSerializerOptions Json=new(JsonSerializerDefaults.Web);
    public static void MapStudioUnifiedMessaging(this WebApplication app)
    {
        app.Services.GetRequiredService<StudioUnifiedMessaging>().EnsureSchema();
        JobPhotoLinks.Map(app);
        var group=app.MapGroup("/api/messages").RequireAuthorization();
        group.MapGet("/address-book",(ClaimsPrincipal user,StudioAddressBook book)=>Results.Ok(book.GetAll(user)));
        group.MapPost("/contacts",(CreateMessagingContact request,ClaimsPrincipal user,StudioAddressBook book)=>Execute(()=>Results.Ok(book.Get(book.GetOrCreateExternal(request.DisplayName,request.EmailAddress).Id,user))));
        group.MapGet("/identity",(ClaimsPrincipal user,StudioAddressBook book)=>Results.Ok(book.GetAll(user).FirstOrDefault(e=>string.Equals(e.UserName,CurrentUser(user),StringComparison.OrdinalIgnoreCase))));
        group.MapGet("/inbox/workspaces",(ClaimsPrincipal user,StudioUnifiedInbox inbox)=>Results.Ok(inbox.ListWorkspaceFilters(user)));
        group.MapGet("/inbox",(int? offset,int? limit,string? query,Guid? jobId,bool? unreadOnly,string? mailbox,ClaimsPrincipal user,StudioUnifiedInbox inbox)=>Results.Ok(inbox.Get(user,offset??0,limit??100,query,jobId,unreadOnly??false,mailbox)));
        group.MapGet("/email/{id:guid}/classification",(Guid id,ClaimsPrincipal user,StudioSystemMessages messages)=>
            Execute(()=>Results.Ok(messages.GetSettings(id,user))));
        group.MapPut("/email/{id:guid}/classification",(Guid id,SystemMessageEdit edit,ClaimsPrincipal user,StudioSystemMessages messages)=>
            Execute(()=>{messages.Edit(id,edit,user);return Results.NoContent();}));
        group.MapGet("/email/{id:guid}/original",(Guid id,ClaimsPrincipal user,StudioSystemMessages messages,AttachmentStore legacyFiles,StudioMessageAttachmentStore threadFiles)=>
            Execute(()=>Results.Ok(messages.ReadOriginal(id,user,legacyFiles,threadFiles))));
        group.MapGet("/attention", (ClaimsPrincipal user, StudioUnifiedInbox inbox) => Results.Ok(inbox.GetAttention(user)));
        group.MapPost("/conversations/{conversationId:guid}/messages/{messageId:guid}/displayed",
            (Guid conversationId,Guid messageId,ClaimsPrincipal user,StudioUnifiedInbox inbox)=>Execute(()=>Results.Ok(inbox.MarkIncomingDisplayed(conversationId,messageId,user))));
        group.MapGet("/threads/{threadId:guid}/deliveries",(Guid threadId,ClaimsPrincipal user,StudioUnifiedMessaging router)=>Execute(()=>Results.Ok(router.GetDeliveries(threadId,user))));
        group.MapGet("/threads/{threadId:guid}/recipients",(Guid threadId,ClaimsPrincipal user,StudioInAppMessageStore messages,StudioAddressBook book,StudioDatabase db)=>Execute(()=>
        {
            messages.AssertThreadAccess(threadId,user);
            using var c=db.OpenConnection();using var q=new NpgsqlCommand("""
                select destination_id from studio_message_route_recipients where message_id=(
                    select m.id from studio_inapp_messages m where m.thread_id=$1
                    and exists(select 1 from studio_message_route_recipients r where r.message_id=m.id)
                    order by m.created_at_utc desc limit 1)
                """,c);Add(q,threadId);using var r=q.ExecuteReader();List<Guid> ids=[];while(r.Read())ids.Add(r.GetGuid(0));r.Close();
            var available=book.GetAll(user);var recipients=available.Where(e=>ids.Contains(e.Id)).ToArray();
            if(recipients.Length==0)
            {
                var names=messages.GetThreadParticipants(threadId).Where(n=>!string.Equals(n,CurrentUser(user),StringComparison.OrdinalIgnoreCase)).ToHashSet(StringComparer.OrdinalIgnoreCase);
                recipients=available.Where(e=>e.UserName is not null&&names.Contains(e.UserName)).ToArray();
            }
            return Results.Ok(recipients);
        }));
        group.MapPost("/jobs/{jobId:guid}/send-photos", async (Guid jobId, JobPhotoSendRequest request, ClaimsPrincipal user,
            StudioDatabase db, JobAccessService access, StudioAddressBook book, StudioUnifiedMessaging router,
            StudioInAppMessageStore messages, Common.Storage.IFileStorage storage, IWebHostEnvironment environment, IConfiguration configuration,
            IHubContext<StudioMessageHub> hub, CancellationToken token) =>
        {
            try
            {
                var result = await JobPhotoDelivery.SendAsync(jobId, request, user, db, access, book, router, messages, storage, environment, configuration, token);
                foreach(var participant in messages.GetThreadParticipants(result.ThreadId))
                    await hub.Clients.Group(StudioMessageHub.UserGroup(participant)).SendAsync("threadChanged",result.ThreadId,token);
                return Results.Ok(result);
            }
            catch(UnauthorizedAccessException){return Results.Forbid();}
            catch(KeyNotFoundException){return Results.NotFound();}
            catch(ArgumentException ex){return Results.BadRequest(new{error=ex.Message});}
            catch(InvalidOperationException ex){return Results.BadRequest(new{error=ex.Message});}
        });
        group.MapPost("/send",async(HttpRequest http,ClaimsPrincipal user,StudioUnifiedMessaging router,StudioInAppMessageStore messages,IHubContext<StudioMessageHub> hub,CancellationToken token)=>
        {
            try
            {
                if(!http.HasFormContentType)return Results.BadRequest(new{error="A multipart message form is required."});
                var form=await http.ReadFormAsync(token);
                var request=JsonSerializer.Deserialize<UnifiedSendRequest>(form["message"].ToString(),Json)??throw new InvalidOperationException("Message details are required.");
                var result=await router.SendAsync(request,form.Files,user,token);
                foreach(var participant in messages.GetThreadParticipants(result.ThreadId))
                    await hub.Clients.Group(StudioMessageHub.UserGroup(participant)).SendAsync("threadChanged",result.ThreadId,token);
                return Results.Ok(result);
            }
            catch(JsonException){return Results.BadRequest(new{error="Invalid message details."});}
            catch(UnauthorizedAccessException){return Results.Forbid();}
            catch(KeyNotFoundException){return Results.NotFound();}
            catch(InvalidOperationException ex){return Results.BadRequest(new{error=ex.Message});}
        }).DisableAntiforgery();
        group.MapPost("/{messageId:guid}/retry-routing",async(Guid messageId,ClaimsPrincipal user,StudioUnifiedMessaging router,CancellationToken token)=>
        {
            try{return Results.Ok(await router.RetryRoutingAsync(messageId,user,token));}
            catch(UnauthorizedAccessException){return Results.Forbid();}catch(KeyNotFoundException){return Results.NotFound();}
            catch(InvalidOperationException ex){return Results.BadRequest(new{error=ex.Message});}
        });
        group.MapPost("/deliveries/{deliveryId:guid}/retry",(Guid deliveryId,RetryStudioDelivery request,ClaimsPrincipal user,StudioUnifiedMessaging router)=>Execute(()=>
        {router.RetryDelivery(deliveryId,user,request.ReconciledNotSent);return Results.Accepted();}));
        var admin=app.MapGroup("/api/admin/messaging").RequireAuthorization(new AuthorizeAttribute{Roles="Administrator"});
        admin.MapGet("/address-book",(StudioAddressBook book)=>Results.Ok(book.GetAll()));
        admin.MapGet("/unresolved",(Aegis.Studio.Web.Email.UnroutedEmailStore store)=>Results.Ok(store.GetOpen()));
        admin.MapPost("/unresolved/{id:guid}/reprocess",async(Guid id,Aegis.Studio.Web.Email.StudioEmailIntake inbound,Aegis.Studio.Web.Email.UnroutedEmailStore store,StudioDatabase db,CancellationToken token)=>
        {
            var item=store.Get(id);if(item is null)return Results.NotFound();
            try
            {
                if(!(await inbound.ReceiveAsync(item.ToInboundEmail(),token)).Routed)return Results.UnprocessableEntity(new{error="No registered Studio destination or verified reply correlation matched. Correct routing configuration first."});
                using var c=db.OpenConnection();using var q=new NpgsqlCommand("update studio_unrouted_email set resolved_at_utc=now() where id=$1",c);Add(q,id);q.ExecuteNonQuery();return Results.Ok(new{resolved=true});
            }
            catch(InvalidOperationException ex){return Results.BadRequest(new{error=ex.Message});}
        });
        admin.MapPut("/address-book/{id:guid}",(Guid id,StudioAddressEntry entry,StudioAddressBook book)=>Execute(()=>
            id!=entry.Id?Results.BadRequest(new{error="Route identity mismatch."}):Results.Ok(book.Save(entry))));
    }
    private static IResult Execute(Func<IResult> action)
    {
        try{return action();}catch(UnauthorizedAccessException){return Results.Forbid();}catch(KeyNotFoundException){return Results.NotFound();}
        catch(InvalidOperationException ex){return Results.BadRequest(new{error=ex.Message});}
        catch(PostgresException ex) when(ex.SqlState=="23505"){return Results.Conflict(new{error="This address is already registered. Refresh the address book."});}
    }
}


