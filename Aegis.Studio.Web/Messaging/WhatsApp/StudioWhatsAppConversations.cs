using System.Security.Claims;
using System.Text.Json;
using Aegis.Studio.Web.Crm;
using Aegis.Studio.Web.Email;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Storage;
using Aegis.Studio.Web.Workflow;
using Microsoft.AspNetCore.Authorization;
using Npgsql;
using static Aegis.Studio.Web.Messaging.StudioUnifiedMessaging;

namespace Aegis.Studio.Web.Messaging.WhatsApp;

internal sealed class StudioWhatsAppConversations(StudioDatabase database, StudioWhatsAppSettings settings,
    StudioStore store, WorkspaceStore workspaces, WorkspaceAccessService workspaceAccess, JobAccessService jobs,
    IConfiguration? configuration = null, AttachmentStore? attachments = null, StudioWhatsAppBudget? budget = null,
    StudioUnifiedMessaging? unified = null)
{
    internal static void Map(WebApplication app)
    {
        var inbox = app.MapGroup("/api/messages/whatsapp").RequireAuthorization();
        inbox.MapGet("/available", (StudioWhatsAppSettings settings) => Results.Ok(new { enabled = settings.RealEnabled }));
        inbox.MapGet("/compose", (Guid? originConversationId, Guid? originThreadId, ClaimsPrincipal user, StudioWhatsAppConversations service) =>
            Execute(() => Results.Ok(service.Compose(new(null, OriginConversationId: originConversationId, OriginThreadId: originThreadId), user))));
        inbox.MapPost("/compose", (StartRequest input, ClaimsPrincipal user, StudioWhatsAppConversations service) =>
            Execute(() => Results.Ok(new { conversationId = service.Start(input, user) })));
        app.MapGet("/api/conversations/{id:guid}/whatsapp", (Guid id, ClaimsPrincipal user, StudioWhatsAppConversations service) =>
            Execute(() => Results.Ok(service.State(id, user)))).RequireAuthorization();
        var admin = app.MapGroup("/api/admin/whatsapp").RequireAuthorization(new AuthorizeAttribute { Roles = "Administrator" });
        admin.MapGet("/failed-events", (StudioWhatsAppSettings settings, StudioWhatsAppInbound inbound) =>
            settings.Enabled ? Results.Ok(inbound.Failures()) : Results.NotFound());
        admin.MapGet("/spending", (StudioWhatsAppBudget budget) => Results.Ok(budget.Summary()));
        admin.MapGet("/public-site-status", async (IConfiguration config, StudioDatabase database,
            StudioWhatsAppSettings settings, CancellationToken token) =>
        {
            bool enabled = settings.RealEnabled && config.GetValue<bool>("PublicSite:WhatsAppExchangeEnabled");
            bool configured = PublicSiteSyncStatus.Source(config) is not null &&
                config["PublicSite:IntegrationToken"] is { Length: >= 32 };
            JsonElement? queue = null;
            if (enabled && configured)
            {
                try
                {
                    using var site = new Aegis.Studio.Web.Intake.PublicSiteClient(config);
                    using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
                    deadline.CancelAfter(TimeSpan.FromSeconds(3));
                    queue = await site.Get("/api/v1/whatsapp/status", deadline.Token);
                }
                catch (Exception) when (!token.IsCancellationRequested)
                {
                    // An unreachable integration does not affect core readiness.
                }
            }
            return Results.Ok(new
            {
                enabled, configured, publicSiteReachable = queue.HasValue, queue,
                lastSuccessfulRetrievalUtc = PublicSiteSyncStatus.LastSuccess(database, config, "WhatsApp event retrieval"),
                lastSuccessfulAcknowledgmentUtc = PublicSiteSyncStatus.LastSuccess(database, config, "WhatsApp acknowledgments")
            });
        });
        admin.MapPost("/spending/reconcile", (BillingInput input, ClaimsPrincipal user, StudioWhatsAppSettings settings,
            StudioWhatsAppBudget budget) => Execute(() =>
        {
            var sender = settings.Senders.SingleOrDefault(item => item.PhoneNumberId == input.PhoneNumberId)
                ?? throw new KeyNotFoundException();
            budget.RecordBilling(sender.Scope, input.Month, input.CoveredUntil, input.Usd, CurrentUser(user));
            return Results.Ok(budget.Summary());
        }));
        admin.MapPost("/retry-inbound", (StudioWhatsAppSettings settings, StudioWhatsAppInbound inbound) =>
        {
            if (!settings.Enabled) return Results.NotFound();
            inbound.RetryFailed();
            return Results.NoContent();
        });
    }

    internal Guid GetOrCreate(NpgsqlConnection c, NpgsqlTransaction tx, StudioWhatsAppOptions sender, string number, string name,
        string providerSender, DateTimeOffset? inboundAt, Guid? workspaceId = null, Guid? jobId = null)
    {
        LockRequest(c, tx, "whatsapp-contact:" + sender.Scope + ":" + number);
        using var find = new NpgsqlCommand("""
            update studio_whatsapp_contacts set last_inbound_at=greatest(last_inbound_at,$3::timestamptz),
                provider_sender=case when $3::timestamptz is null then provider_sender else $4 end
            where provider_scope=$1 and participant=$2 returning conversation_id
            """, c, tx);
        Add(find, sender.Scope, number, inboundAt, providerSender);
        if (find.ExecuteScalar() is Guid existing) return existing;

        Guid id = Guid.NewGuid();
        Guid? client = null;
        if (!sender.IsSimulation && StudioInquiryAssociations.PhoneCandidates(c, tx, number) is { Length: 1 } matches)
            client = matches[0].Id;
        using var insert = new NpgsqlCommand("""
            with created as (
                insert into studio_conversations(id,workspace_id,subject,contact_name,contact_address,channel,created_at_utc,client_id,job_id)
                values($1,$2,$3,$4,$5,'WhatsApp',now(),$6,$10) returning id
            )
            insert into studio_whatsapp_contacts(provider_scope,participant,conversation_id,provider_sender,last_inbound_at)
            select $7,$5,id,$8,$9::timestamptz from created
            """, c, tx);
        workspaceId ??= DefaultWorkspace(sender)?.Id ?? throw new WhatsAppDispatchException("Choose one enabled workspace for incoming messages.");
        Add(insert, id, workspaceId, (sender.IsSimulation ? "Simulated WhatsApp · " : "WhatsApp · ") + name, name, number, client, sender.Scope, providerSender, inboundAt, jobId);
        insert.ExecuteNonQuery();
        if (client.HasValue) StudioInquiryAssociations.History(c, tx, id, null, "Automatic client match", "Studio WhatsApp", null, client);
        return id;
    }

    internal Guid Start(StartRequest input, ClaimsPrincipal user)
    {
        var origin = ComposeOrigin(input, user);
        var eligible = AvailableSenders(user, origin?.WorkspaceId);
        var sender = input.PhoneNumberId is null
            ? eligible[0]
            : eligible.FirstOrDefault(sender => sender.PhoneNumberId == input.PhoneNumberId) ?? throw new UnauthorizedAccessException();
        string number = StudioWhatsAppOptions.Normalize(input.Number) ?? throw new ArgumentException("Enter a valid WhatsApp number with its country code.");
        if (origin?.Number is { } savedNumber && number != savedNumber)
            throw new ArgumentException("Use the client's saved WhatsApp number.");
        if (!sender.Allows(number)) throw new WhatsAppDispatchException("This recipient is outside the configured WhatsApp recipient list.");
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        if (origin?.ClientId is Guid clientId &&
            (StudioInquiryAssociations.PhoneCandidates(c, tx, number) is not { Length: 1 } matches || matches[0].Id != clientId))
            throw new ArgumentException("Confirm an unambiguous telephone number on the client record before sending.");
        Guid id = GetOrCreate(c, tx, sender, number, origin?.Name ?? number, number.TrimStart('+'), null, origin?.WorkspaceId, origin?.JobId);
        var conversation = store.GetConversation(id);
        if (conversation is not null && !Can(conversation, user, "ReplyRequester")) throw new UnauthorizedAccessException();
        if (conversation is not null && origin?.ClientId is Guid expectedClient)
        {
            using var linked = new NpgsqlCommand("""
                select coalesce(j.client_id,v.client_id) from studio_conversations v left join studio_jobs j on j.id=v.job_id where v.id=$1
                """, c, tx);
            Add(linked, id);
            if (linked.ExecuteScalar() is Guid actual && actual != expectedClient)
                throw new ArgumentException("This WhatsApp conversation is linked to a different client.");
        }
        tx.Commit();
        return id;
    }

    private int WarningPercent() => budget?.WarningPercent() ?? 0;

    internal IReadOnlyList<ComposeSender> ComposeOptions(ClaimsPrincipal user) =>
        Compose(new(null), user).Senders;

    internal ComposeDetails Compose(StartRequest input, ClaimsPrincipal user)
    {
        var origin = ComposeOrigin(input, user);
        var senders = AvailableSenders(user, origin?.WorkspaceId)
            .Select(sender => new ComposeSender(sender.PhoneNumberId, sender.Label)).ToArray();
        return new(senders, WarningPercent(), origin?.Number);
    }

    private ComposePlacement? ComposeOrigin(StartRequest input, ClaimsPrincipal user)
    {
        if (input.OriginConversationId.HasValue && input.OriginThreadId.HasValue)
            throw new ArgumentException("Choose one originating conversation.");
        if (!input.OriginConversationId.HasValue && !input.OriginThreadId.HasValue) return null;
        if (!settings.RealEnabled) throw new KeyNotFoundException();
        using var c = database.OpenConnection();
        if (input.OriginConversationId is Guid conversationId)
        {
            var conversation = store.GetConversation(conversationId) ?? throw new KeyNotFoundException();
            if (!Can(conversation, user, "ReplyRequester")) throw new UnauthorizedAccessException();
            if (conversation.Channel == "WhatsApp")
                throw new ArgumentException("Reply within the existing WhatsApp conversation.");
            using var source = new NpgsqlCommand("""
                select coalesce(j.workspace_id,v.workspace_id),v.job_id,coalesce(j.client_id,v.client_id)
                from studio_conversations v left join studio_jobs j on j.id=v.job_id where v.id=$1
                """, c);
            Add(source, conversationId);
            return ReadPlacement(source, user);
        }

        Guid threadId = input.OriginThreadId!.Value;
        (unified ?? throw new KeyNotFoundException()).AssertSendAccess(threadId, user);
        using var thread = new NpgsqlCommand("""
            with latest_routed_message as (
                select m.id from studio_inapp_messages m where m.thread_id=$1
                  and exists(select 1 from studio_message_route_recipients r where r.message_id=m.id)
                order by m.created_at_utc desc, m.id desc limit 1
            ), single_recipient as (
                select (array_agg(r.destination_id))[1] id from studio_message_route_recipients r
                join latest_routed_message m on m.id=r.message_id having count(*)=1
            )
            select case when t.scope_type='Workspace' then t.scope_id else j.workspace_id end,j.id,coalesce(j.client_id,p.id)
            from studio_message_threads t left join studio_jobs j on t.scope_type='Job' and j.id=t.scope_id
            left join studio_clients p on p.id=(select id from single_recipient) where t.id=$1
            """, c);
        Add(thread, threadId);
        return ReadPlacement(thread, user);
    }

    private ComposePlacement ReadPlacement(NpgsqlCommand source, ClaimsPrincipal user)
    {
        using var r = source.ExecuteReader();
        if (!r.Read()) throw new KeyNotFoundException();
        Guid? workspace = r.IsDBNull(0) ? null : r.GetGuid(0);
        Guid? job = r.IsDBNull(1) ? null : r.GetGuid(1);
        Guid? client = r.IsDBNull(2) ? null : r.GetGuid(2);
        r.Close();
        if (client is not Guid id) return new(workspace, job, null, null, null);
        new CrmAccess(database, user).Client(id, CrmPermissions.Send);
        using var contact = new NpgsqlCommand("""
            select phone,display_name,studio_crm_channel_allowed(id,'WhatsApp') from studio_clients
            where id=$1 and archived_at_utc is null and merged_into_id is null
            """, source.Connection);
        Add(contact, id);
        using var profile = contact.ExecuteReader();
        if (!profile.Read()) throw new KeyNotFoundException();
        if (!profile.GetBoolean(2)) throw new ArgumentException("This client's communication preferences block WhatsApp.");
        string number = StudioWhatsAppOptions.Normalize(ReadText(profile, 0))
            ?? throw new ArgumentException("Add a valid international telephone number to the client record before sending via WhatsApp.");
        return new(workspace, job, id, number, profile.GetString(1));
    }

    private StudioWhatsAppOptions[] AvailableSenders(ClaimsPrincipal user, Guid? authorizedWorkspace)
    {
        if (!settings.Enabled) throw new KeyNotFoundException();
        var eligible = settings.Senders.Where(sender => !sender.IsSimulation && DefaultWorkspace(sender) is { } workspace &&
            (authorizedWorkspace.HasValue || workspaceAccess.HasPermission(user, workspace.Id, "ReplyRequester"))).ToArray();
        return eligible.Length > 0 ? eligible : throw new UnauthorizedAccessException();
    }

    private StudioWorkspaceDefinition? DefaultWorkspace(StudioWhatsAppOptions sender)
    {
        if (string.Equals(sender.DefaultWorkspace, "Unassigned", StringComparison.OrdinalIgnoreCase))
            return workspaces.Get(WorkflowRules.UnassignedWorkspaceId) is { IsEnabled: true } unassigned ? unassigned : null;

        var matches = workspaces.GetAll().Where(w => w.Name.Equals(sender.DefaultWorkspace, StringComparison.OrdinalIgnoreCase) ||
            string.Equals(w.RouteKey, sender.DefaultWorkspace, StringComparison.OrdinalIgnoreCase) ||
            w.Id.ToString("D") == sender.DefaultWorkspace).ToArray();
        return matches.Length == 1 ? matches[0] : null;
    }

    internal IResult Queue(StudioConversation conversation, AddMessageRequest request, ClaimsPrincipal user) => Execute(() =>
    {
        if (!Can(conversation, user, "ReplyRequester")) throw new UnauthorizedAccessException();
        if (request.RequestId is not Guid id || id == Guid.Empty) throw new ArgumentException("A WhatsApp reply identifier is required.");
        string body = request.Body?.Trim() ?? "";
        var validity = Contact(conversation.Id);
        var sender = settings.ByScope(validity.Scope);
        if (sender?.IsSimulation == true && !user.IsInRole("Administrator")) throw new UnauthorizedAccessException();
        if (sender is null || !sender.Allows(validity.Number))
            throw new WhatsAppDispatchException("This conversation is unavailable for the configured WhatsApp account or recipient restrictions.");
        string actor = CurrentUser(user);
        var metadata = new Dictionary<string, string> { ["WhatsApp.Scope"] = validity.Scope };
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        LockRequest(c, tx, "whatsapp-reply:" + id);
        using var prior = new NpgsqlCommand("""
            select exists(select 1 from studio_outbound_email where id=$1 and conversation_id=$2 and
                delivery_channel='WhatsApp' and lower(sent_by_user_name)=lower($3))
            """, c, tx);
        Add(prior, id, conversation.Id, actor);
        if ((bool)prior.ExecuteScalar()!) return Results.Ok(new { messageId = id });

        StudioWhatsAppMedia.Format? format = null;
        if (request.WhatsAppAttachmentId is Guid file)
        {
            if (!Can(conversation, user, "ViewAttachments")) throw new UnauthorizedAccessException();
            using var attachment = new NpgsqlCommand("""
                select content_type,size_bytes from studio_attachments
                where id=$1 and conversation_id=$2 and visibility='External' and storage_status='Stored'
                """, c, tx);
            Add(attachment, file, conversation.Id);
            using var row = attachment.ExecuteReader();
            if (!row.Read() || (format = StudioWhatsAppMedia.Describe(row.GetString(0))) is null ||
                row.GetInt64(1) <= 0 || row.GetInt64(1) > format.Limit || request.WhatsAppVoice && format.Type != "audio")
                throw new ArgumentException("Choose a supported external attachment for this message.");
            metadata["WhatsApp.AttachmentId"] = file.ToString("D");
            if (request.WhatsAppVoice) metadata["WhatsApp.Voice"] = "true";
        }
        else if (request.WhatsAppVoice) throw new ArgumentException("Choose an audio file for the voice message.");

        if (request.WhatsAppTemplate is string name)
        {
            var template = sender.ApprovedTemplate(name, request.WhatsAppTemplateLanguage)
                ?? throw new ArgumentException("Choose an approved WhatsApp template.");
            if (template.HeaderType != format?.Type || request.WhatsAppVoice)
                throw new ArgumentException("Attach the media type required by the approved template.");
            var fields = request.WhatsAppTemplateParameters ?? [];
            if (fields.Length != template.BodyParameters || fields.Any(p => string.IsNullOrWhiteSpace(p) || p.Length > 1024 || p.Contains('|')))
                throw new ArgumentException("Provide the required template parameters.");
            metadata["WhatsAppTemplateName"] = template.Name;
            metadata["WhatsAppTemplateLanguage"] = template.Language;
            metadata["WhatsAppTemplateParameters"] = string.Join('|', fields);
            body = "WhatsApp template: " + template.Name;
        }
        else
        {
            if (validity.WindowCloses is null || validity.WindowCloses <= DateTimeOffset.UtcNow) throw ClosedWindow();
            if (format is null && (body.Length is < 1 or > 4096))
                throw new ArgumentException("Write a WhatsApp reply of up to 4096 characters.");
            if (format is not null && (body.Length > 1024 || format.Type == "audio" && body.Length > 0))
                throw new ArgumentException("Use a caption of up to 1024 characters for media. Audio messages have no caption.");
            if (format is not null && body.Length == 0)
            {
                body = request.WhatsAppVoice ? "Voice message" : $"{format.Type} attachment";
                metadata["WhatsApp.NoCaption"] = "true";
            }
        }

        using var client = new NpgsqlCommand("""
            select coalesce(j.client_id,c.client_id) from studio_conversations c left join studio_jobs j on j.id=c.job_id where c.id=$1
            """, c, tx);
        Add(client, conversation.Id);
        if (client.ExecuteScalar() is Guid clientId) new CrmAccess(database, user).Client(clientId, CrmPermissions.Send);

        if (request.ReplyToMessageId is Guid replyTo)
        {
            using var reply = new NpgsqlCommand("""
                select coalesce(w.provider_message_id,d.provider_message_id)
                from studio_messages m left join studio_whatsapp_messages w on w.message_id=m.id
                left join studio_whatsapp_dispatch d on d.delivery_id=m.id
                where m.id=$1 and m.conversation_id=$2
                """, c, tx);
            Add(reply, replyTo, conversation.Id);
            if (reply.ExecuteScalar() is not string external) throw new KeyNotFoundException();
            metadata["WhatsApp.ReplyTo"] = external;
        }

        using var insert = new NpgsqlCommand("""
            with created as (
                insert into studio_messages(id,conversation_id,author_user_name,author_display_name,visibility,body,created_at_utc)
                values($1,$2,$3,$4,'External',$5,now()) returning id
            )
            insert into studio_outbound_email(id,conversation_id,from_address,to_address,subject,body,status,created_at_utc,kind,sent_by_user_name,
                sending_identity_type,delivery_channel,delivery_metadata)
            select id,$2,$6,$7,$8,$5,'Pending',now(),'Reply',$3,'Workspace','WhatsApp',$9::jsonb from created
            """, c, tx);
        Add(insert, id, conversation.Id, actor, user.Identity?.Name ?? actor, body, sender.PhoneNumberId, validity.Number,
            conversation.Subject, JsonSerializer.Serialize(metadata));
        insert.ExecuteNonQuery();
        tx.Commit();
        return Results.Ok(new { messageId = id });
    });

    internal sealed record WorkflowRequest(Guid RequestId, long? EditVersion = null);

    internal static async Task<IResult> ExecuteWorkflow(Func<Task<IResult>> operation)
    {
        try { return await operation(); }
        catch (UnauthorizedAccessException) { return Results.Forbid(); }
        catch (KeyNotFoundException) { return Results.NotFound(); }
        catch (ArgumentException error) { return Results.BadRequest(new { error = error.Message }); }
        catch (WhatsAppDispatchException error) { return Results.BadRequest(new { error = error.Message }); }
        catch (PostgresException error) when (error.SqlState == PostgresErrorCodes.UniqueViolation)
        { return Results.Conflict(new { error = "The WhatsApp request identifier is already in use." }); }
    }

    internal sealed record WorkflowMessage(Guid RequestId, Guid ClientId, Guid WorkspaceId, Guid? JobId,
        string Workflow, string Subject, string Body, byte[]? Pdf = null, string? FileName = null, Guid? QuotationId = null);

    internal async Task<Guid> QueueWorkflowAsync(WorkflowMessage input, ClaimsPrincipal user, CancellationToken token)
    {
        if (input.RequestId == Guid.Empty || string.IsNullOrWhiteSpace(input.Body) || input.Body.Length > 4096)
            throw new ArgumentException("A WhatsApp message identifier and a message of up to 4096 characters are required.");
        var sender = settings.Senders.FirstOrDefault(candidate => !candidate.IsSimulation)
            ?? throw new ArgumentException("Configure a WhatsApp sender first.");
        if (input.JobId is Guid job ? !jobs.HasPermission(user, job, "ReplyRequester") :
            !workspaceAccess.HasPermission(user, input.WorkspaceId, "ReplyRequester")) throw new UnauthorizedAccessException();
        var access = new CrmAccess(database, user);
        access.Workspace(input.WorkspaceId);
        access.Client(input.ClientId, CrmPermissions.Send);

        string actor = CurrentUser(user);
        using var c = database.OpenConnection();
        using var contactTx = c.BeginTransaction();
        using var client = new NpgsqlCommand("""
            select p.phone, p.display_name from studio_clients p where p.id=$1 and p.archived_at_utc is null
            and p.merged_into_id is null and studio_crm_channel_allowed(p.id,'WhatsApp')
            """, c, contactTx);
        Add(client, input.ClientId);
        using var row = client.ExecuteReader();
        if (!row.Read() || row.IsDBNull(0) || StudioWhatsAppOptions.Normalize(row.GetString(0)) is not string number || !sender.Allows(number))
            throw new ArgumentException("A permitted WhatsApp number is required for this client.");
        string name = row.GetString(1);
        row.Close();
        if (StudioInquiryAssociations.PhoneCandidates(c, contactTx, number) is not { Length: 1 } candidates ||
            candidates[0].Id != input.ClientId)
            throw new ArgumentException("Resolve the shared or ambiguous client telephone number before sending.");
        Guid conversation = GetOrCreate(c, contactTx, sender, number, name, number.TrimStart('+'), null);
        using var association = new NpgsqlCommand("select client_id from studio_conversations where id=$1", c, contactTx);
        Add(association, conversation);
        if (association.ExecuteScalar() is Guid linked && linked != input.ClientId)
            throw new ArgumentException("This WhatsApp conversation belongs to a different client.");
        contactTx.Commit();

        using var tx = c.BeginTransaction();
        LockRequest(c, tx, "whatsapp-reply:" + input.RequestId);
        using var existing = new NpgsqlCommand("""
            select exists(select 1 from studio_outbound_email where id=$1 and conversation_id=$2 and kind='WhatsAppWorkflow'
                and lower(sent_by_user_name)=lower($3))
            """, c, tx);
        Add(existing, input.RequestId, conversation, actor);
        if ((bool)existing.ExecuteScalar()!) return input.RequestId;
        var metadata = new Dictionary<string,string> { ["WhatsApp.Scope"] = sender.Scope, ["WhatsApp.Workflow"] = input.Workflow };
        if (Contact(conversation).WindowCloses is not DateTimeOffset expires || expires <= DateTimeOffset.UtcNow)
        {
            string key = $"Messaging:WhatsApp:Workflows:{input.Workflow}";
            string? templateName = configuration?[$"{key}:TemplateName"];
            var template = sender.ApprovedTemplate(templateName, configuration?[$"{key}:TemplateLanguage"] ?? "en_US")
                ?? throw new ArgumentException("The WhatsApp service window has closed. Configure the approved template for this workflow.");
            if (template.HeaderType != (input.Pdf is null ? null : "document") || template.BodyParameters > 1)
                throw new ArgumentException("The approved workflow template must use the matching media header and at most one body parameter.");
            metadata["WhatsAppTemplateName"] = template.Name;
            metadata["WhatsAppTemplateLanguage"] = template.Language;
            if (template.BodyParameters == 1) metadata["WhatsAppTemplateParameters"] = TemplateText(input.Body);
        }
        if (input.Pdf is { } pdf)
        {
            if (pdf.Length > StudioWhatsAppMedia.UploadLimit || !StudioWhatsAppMedia.Matches(pdf, "application/pdf"))
                throw new ArgumentException("The quotation PDF exceeds the supported size or format.");
            var file = await (attachments ?? throw new InvalidOperationException("Studio attachment storage is unavailable."))
                .AddBytesAsync(conversation, StudioWhatsAppMedia.SafeName(input.FileName,"pdf","quotation"),
                    "application/pdf", pdf, "External", actor, token, $"whatsapp-workflow:{input.RequestId:D}");
            if (file.ConversationId != conversation) throw new ArgumentException("The request already owns a different attachment.");
            metadata["WhatsApp.AttachmentId"] = file.Id.ToString("D");
        }

        using var submit = new NpgsqlCommand("""
            with created as (
              insert into studio_messages(id,conversation_id,author_user_name,author_display_name,visibility,body,created_at_utc)
              values($1,$2,$3,$4,'External',$5,now()) returning id
            )
            insert into studio_outbound_email(id,conversation_id,from_address,to_address,subject,body,status,created_at_utc,kind,
                sent_by_user_name,sending_identity_type,delivery_channel,delivery_metadata)
            select id,$2,$6,$7,$8,$5,'Pending',now(),'WhatsAppWorkflow',$3,'Provider','WhatsApp',$9::jsonb from created
            """, c, tx);
        Add(submit, input.RequestId, conversation, actor, user.Identity?.Name ?? actor, input.Body, sender.PhoneNumberId,
            number, input.Subject, JsonSerializer.Serialize(metadata));
        submit.ExecuteNonQuery();
        if (input.QuotationId is Guid quote)
        {
            using var log = new NpgsqlCommand("insert into studio_quotation_deliveries(quotation_id,delivery_id) values($1,$2)", c, tx);
            Add(log, quote, input.RequestId);
            log.ExecuteNonQuery();
        }
        tx.Commit();
        return input.RequestId;
    }

    internal static string TemplateText(string text)
    {
        string value = string.Join(' ', text.Replace('|',' ').Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
        if (value.Length > 1024) throw new ArgumentException("The WhatsApp template parameter exceeds 1024 characters.");
        return value;
    }

    private (string Scope, string Number, DateTimeOffset? WindowCloses) Contact(Guid id)
    {
        using var c = database.OpenConnection();
        using var query = new NpgsqlCommand("""
            select provider_scope,participant,last_inbound_at+interval '24 hours' from studio_whatsapp_contacts where conversation_id=$1
            """, c);
        Add(query, id);
        using var r = query.ExecuteReader();
        if (!r.Read()) throw new KeyNotFoundException();
        return (r.GetString(0), r.GetString(1), r.IsDBNull(2) ? null : r.GetFieldValue<DateTimeOffset>(2));
    }

    internal sealed record DispatchContext(Guid ConversationId, DateTimeOffset? FreeEntryUntil);

    internal DispatchContext CheckDispatch(StudioWhatsAppOptions sender, Guid delivery, string number, IReadOnlyDictionary<string, string> metadata)
    {
        using var c = database.OpenConnection();
        using var query = new NpgsqlCommand("""
            select coalesce(e.conversation_id,'00000000-0000-0000-0000-000000000000'::uuid),
                   w.last_inbound_at+interval '24 hours', w.free_entry_until,
                   case when e.kind='StaffWhatsApp'
                        then exists(select 1 from studio_notifications n join studio_user_profiles p
                                   on lower(n.user_name)=lower(p.user_name) where n.id=e.id and n.channel='WhatsApp'
                                     and p.whatsapp_enabled and studio_crm_normalize_phone(p.whatsapp_mobile)=substring($3 from 2)
                                     and not exists(select 1 from studio_employees s where lower(s.user_name)=lower(n.user_name) and not s.is_active))
                        else studio_crm_channel_allowed(coalesce(j.client_id,v.client_id),'WhatsApp') and
                             not exists(select 1 from studio_clients p where p.archived_at_utc is null and p.merged_into_id is null
                               and studio_crm_normalize_phone(p.phone)=substring($3 from 2)
                               and not studio_crm_channel_allowed(p.id,'WhatsApp'))
                   end
            from studio_outbound_email e left join studio_conversations v on v.id=e.conversation_id
            left join studio_jobs j on j.id=v.job_id
            left join studio_whatsapp_contacts w on w.provider_scope=$2 and w.participant=$3
            where e.id=$1 and e.to_address=$3 and e.delivery_channel='WhatsApp'
              and ((e.kind='Reply' and w.conversation_id=v.id and e.from_address=$4)
                   or (e.sending_identity_type='Provider' and e.kind in ('DepositRequest','ClientReminder','StaffWhatsApp','WhatsAppWorkflow')
                       and e.from_address in ($4,'Configured WhatsApp provider')))
            """, c);
        Add(query, delivery, sender.Scope, number, sender.PhoneNumberId);
        using var r = query.ExecuteReader();
        if (!r.Read() || !r.GetBoolean(3)) throw new WhatsAppDispatchException("Recipient communication preferences or routing block WhatsApp.");
        var now = DateTimeOffset.UtcNow;
        if (metadata.GetValueOrDefault("WhatsAppTemplateName") is string name)
        {
            var template = sender.ApprovedTemplate(name, metadata.GetValueOrDefault("WhatsAppTemplateLanguage"));
            if (template is null) throw new WhatsAppDispatchException("The WhatsApp template is no longer configured.");
            if ((template.HeaderType is not null) != metadata.ContainsKey("WhatsApp.AttachmentId"))
                throw new WhatsAppDispatchException("The approved template and the attached media no longer match.");
            string[] parameters = metadata.GetValueOrDefault("WhatsAppTemplateParameters") is { Length: > 0 } raw ? raw.Split('|') : [];
            if (parameters.Length != template.BodyParameters || parameters.Any(param => string.IsNullOrWhiteSpace(param) || param.Length > 1024))
                throw new WhatsAppDispatchException("Provide the required WhatsApp template parameters.");
        }
        else if (r.IsDBNull(1) || r.GetFieldValue<DateTimeOffset>(1) <= now) throw ClosedWindow();
        return new(r.GetGuid(0), r.IsDBNull(2) ? null : r.GetFieldValue<DateTimeOffset>(2));
    }

    internal StudioWhatsAppOptions? ResolveSender(Guid delivery, IReadOnlyDictionary<string, string> metadata)
    {
        if (metadata.TryGetValue("WhatsApp.Scope", out var scope)) return settings.ByScope(scope);
        // Older booking requests and reminders queued by Studio use the default configured sender.
        using var c = database.OpenConnection();
        using var cmd = new NpgsqlCommand("""
            select coalesce(w.provider_scope,'') from studio_outbound_email e
            left join studio_whatsapp_contacts w on w.conversation_id=e.conversation_id
            where e.id=$1 and e.delivery_channel='WhatsApp' and e.kind in ('DepositRequest','ClientReminder')
              and e.sending_identity_type='Provider'
            """, c);
        Add(cmd, delivery);
        if (cmd.ExecuteScalar() is not string existing) return null;
        return existing.Length == 0 ? settings.Senders.FirstOrDefault(sender => !sender.IsSimulation)
            : settings.ByScope(existing);
    }

    private object State(Guid id, ClaimsPrincipal user)
    {
        if (store.GetConversation(id) is not { Channel: "WhatsApp" } conversation) throw new KeyNotFoundException();
        if (!Can(conversation, user, "ViewConversation")) throw new UnauthorizedAccessException();
        var contact = Contact(id);
        if (contact.Scope == StudioWhatsAppSimulator.Sender.Scope && !user.IsInRole("Administrator"))
            throw new UnauthorizedAccessException();
        using var c = database.OpenConnection();
        using var cmd = new NpgsqlCommand("""
            select m.id,w.reply_to_provider_id,e.status,e.last_error,e.provider_message_id,
                   coalesce(w.metadata->>'attachmentId',e.delivery_metadata->>'WhatsApp.AttachmentId'),w.metadata->>'originalAttachmentId',
                   w.metadata->>'durationSeconds'
            from studio_messages m left join studio_whatsapp_messages w on w.message_id=m.id
            left join studio_outbound_email e on e.id=m.id and e.delivery_channel='WhatsApp'
            where m.conversation_id=$1 and (w.message_id is not null or e.id is not null) order by m.created_at_utc
            """, c);
        Add(cmd, id);
        using var r = cmd.ExecuteReader();
        bool canViewAttachments = Can(conversation, user, "ViewAttachments");
        List<object> messages = [];
        while (r.Read()) messages.Add(new
        {
            messageId = r.GetGuid(0), replyTo = ReadText(r, 1), status = ReadText(r, 2),
            detail = ReadText(r, 3), providerMessageId = ReadText(r, 4),
            attachmentId = canViewAttachments ? ReadText(r, 5) : null,
            originalAttachmentId = canViewAttachments ? ReadText(r, 6) : null,
            durationSeconds = canViewAttachments ? ReadText(r, 7) : null
        });
        r.Close();
        var sender = settings.ByScope(contact.Scope);
        bool canSend = sender?.Allows(contact.Number) == true && Can(conversation, user, "ReplyRequester");
        return new
        {
            contact.WindowCloses, messages,
            canSend,
            warningPercent = canSend && sender?.IsSimulation == false ? WarningPercent() : 0,
            canAttach = canViewAttachments && Can(conversation, user, "AddAttachments"),
            templates = sender?.Templates ?? [],
            senderLabel = settings.Senders.Count > 1 ? sender?.Label : null
        };
    }

    private bool Can(StudioConversation c, ClaimsPrincipal user, string permission) =>
        c.JobId is Guid job ? jobs.HasPermission(user, job, permission) :
            workspaceAccess.HasPermission(user, c.WorkspaceId, permission == "ViewConversation" ? "View" : permission);

    private static string? ReadText(NpgsqlDataReader r, int index) => r.IsDBNull(index) ? null : r.GetString(index);
    private static WhatsAppDispatchException ClosedWindow() => new("The 24-hour WhatsApp window is closed. Choose an approved template.");

    private static IResult Execute(Func<IResult> operation)
    {
        try { return operation(); }
        catch (UnauthorizedAccessException) { return Results.Forbid(); }
        catch (KeyNotFoundException) { return Results.NotFound(); }
        catch (WhatsAppDispatchException ex) { return Results.BadRequest(new { error = ex.Message }); }
        catch (ArgumentException ex) { return Results.BadRequest(new { error = ex.Message }); }
        catch (PostgresException ex) when (ex.SqlState == PostgresErrorCodes.UniqueViolation)
        {
            return Results.Conflict(new { error = "The reply identifier is already in use." });
        }
    }

    internal sealed record BillingInput(string PhoneNumberId, DateOnly Month, DateTimeOffset CoveredUntil, decimal Usd);
    internal sealed record StartRequest(string? Number, string? PhoneNumberId = null, Guid? OriginConversationId = null, Guid? OriginThreadId = null);
    internal sealed record ComposeSender(string PhoneNumberId, string Label);
    internal sealed record ComposeDetails(IReadOnlyList<ComposeSender> Senders, int WarningPercent, string? Number);
    private sealed record ComposePlacement(Guid? WorkspaceId, Guid? JobId, Guid? ClientId, string? Number, string? Name);
}
