using System.Security.Claims;
using System.Text.Json;
using Aegis.Studio.Web.Crm;
using Aegis.Studio.Web.Email;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Workflow;
using Microsoft.AspNetCore.Authorization;
using Npgsql;
using static Aegis.Studio.Web.Messaging.StudioUnifiedMessaging;

namespace Aegis.Studio.Web.Messaging.WhatsApp;

internal sealed class StudioWhatsAppConversations(StudioDatabase database, StudioWhatsAppSettings settings,
    StudioStore store, WorkspaceStore workspaces, WorkspaceAccessService workspaceAccess, JobAccessService jobs)
{
    internal static void Map(WebApplication app)
    {
        var inbox = app.MapGroup("/api/messages/whatsapp").RequireAuthorization();
        inbox.MapGet("/compose", (ClaimsPrincipal user, StudioWhatsAppConversations service) =>
            Execute(() => Results.Ok(new { senders = service.ComposeOptions(user) })));
        inbox.MapPost("/compose", (StartRequest input, ClaimsPrincipal user, StudioWhatsAppConversations service) =>
            Execute(() => Results.Ok(new { conversationId = service.Start(input, user) })));
        app.MapGet("/api/conversations/{id:guid}/whatsapp", (Guid id, ClaimsPrincipal user, StudioWhatsAppConversations service) =>
            Execute(() => Results.Ok(service.State(id, user)))).RequireAuthorization();
        var admin = app.MapGroup("/api/admin/whatsapp").RequireAuthorization(new AuthorizeAttribute { Roles = "Administrator" });
        admin.MapGet("/failed-events", (StudioWhatsAppSettings settings, StudioWhatsAppInbound inbound) =>
            settings.Enabled ? Results.Ok(inbound.Failures()) : Results.NotFound());
        admin.MapPost("/retry-inbound", (StudioWhatsAppSettings settings, StudioWhatsAppInbound inbound) =>
        {
            if (!settings.Enabled) return Results.NotFound();
            inbound.RetryFailed();
            return Results.NoContent();
        });
    }

    internal Guid GetOrCreate(NpgsqlConnection c, NpgsqlTransaction tx, StudioWhatsAppOptions sender, string number, string name, string providerSender, DateTimeOffset? inboundAt)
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
        var matches = StudioInquiryAssociations.PhoneCandidates(c, tx, number);
        Guid? client = matches.Length == 1 ? matches[0].Id : null;
        using var insert = new NpgsqlCommand("""
            with created as (
                insert into studio_conversations(id,workspace_id,subject,contact_name,contact_address,channel,created_at_utc,client_id)
                values($1,$2,$3,$4,$5,'WhatsApp',now(),$6) returning id
            )
            insert into studio_whatsapp_contacts(provider_scope,participant,conversation_id,provider_sender,last_inbound_at)
            select $7,$5,id,$8,$9::timestamptz from created
            """, c, tx);
        var workspace = DefaultWorkspace(sender) ?? throw new WhatsAppDispatchException("Choose one enabled workspace for incoming messages.");
        Add(insert, id, workspace.Id, "WhatsApp · " + name, name, number, client, sender.Scope, providerSender, inboundAt);
        insert.ExecuteNonQuery();
        if (client.HasValue) StudioInquiryAssociations.History(c, tx, id, null, "Automatic client match", "Studio WhatsApp", null, client);
        return id;
    }

    internal Guid Start(StartRequest input, ClaimsPrincipal user)
    {
        var eligible = AvailableSenders(user);
        var sender = input.PhoneNumberId is null
            ? eligible[0]
            : eligible.FirstOrDefault(sender => sender.PhoneNumberId == input.PhoneNumberId) ?? throw new UnauthorizedAccessException();
        string number = StudioWhatsAppOptions.Normalize(input.Number) ?? throw new ArgumentException("Enter a valid WhatsApp number with its country code.");
        if (!sender.Allows(number)) throw new WhatsAppDispatchException("This recipient is outside the configured WhatsApp recipient list.");
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        Guid id = GetOrCreate(c, tx, sender, number, number, number.TrimStart('+'), null);
        var conversation = store.GetConversation(id);
        if (conversation is not null && !Can(conversation, user, "ReplyRequester")) throw new UnauthorizedAccessException();
        tx.Commit();
        return id;
    }

    internal IReadOnlyList<ComposeSender> ComposeOptions(ClaimsPrincipal user) =>
        AvailableSenders(user).Select(sender => new ComposeSender(sender.PhoneNumberId, sender.Label)).ToArray();

    private StudioWhatsAppOptions[] AvailableSenders(ClaimsPrincipal user)
    {
        if (!settings.Enabled) throw new KeyNotFoundException();
        var eligible = settings.Senders.Where(sender => DefaultWorkspace(sender) is { } workspace &&
            workspaceAccess.HasPermission(user, workspace.Id, "ReplyRequester")).ToArray();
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

        if (request.WhatsAppTemplate is string name)
        {
            var template = sender.ApprovedTemplate(name, request.WhatsAppTemplateLanguage)
                ?? throw new ArgumentException("Choose an approved WhatsApp template.");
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
            if (body.Length is < 1 or > 4096) throw new ArgumentException("Write a WhatsApp reply of up to 4096 characters.");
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

    internal void CheckDispatch(StudioWhatsAppOptions sender, Guid delivery, string number, IReadOnlyDictionary<string, string> metadata)
    {
        using var c = database.OpenConnection();
        using var query = new NpgsqlCommand("""
            select w.last_inbound_at+interval '24 hours',
                   studio_crm_channel_allowed(coalesce(j.client_id,v.client_id),'WhatsApp') and
                   not exists(select 1 from studio_clients p where p.archived_at_utc is null and p.merged_into_id is null
                   and studio_crm_normalize_phone(p.phone)=substring($3 from 2) and not studio_crm_channel_allowed(p.id,'WhatsApp'))
            from studio_outbound_email e join studio_conversations v on v.id=e.conversation_id
            join studio_whatsapp_contacts w on w.conversation_id=v.id left join studio_jobs j on j.id=v.job_id
            where e.id=$1 and w.provider_scope=$2 and w.participant=$3 and e.to_address=$3
                and e.from_address=$4 and e.delivery_channel='WhatsApp'
            """, c);
        Add(query, delivery, sender.Scope, number, sender.PhoneNumberId);
        using var r = query.ExecuteReader();
        if (!r.Read() || !r.GetBoolean(1)) throw new WhatsAppDispatchException("Client communication preferences or routing block WhatsApp.");
        bool open = !r.IsDBNull(0) && r.GetFieldValue<DateTimeOffset>(0) > DateTimeOffset.UtcNow;
        if (metadata.GetValueOrDefault("WhatsAppTemplateName") is string name)
        {
            if (sender.ApprovedTemplate(name, metadata.GetValueOrDefault("WhatsAppTemplateLanguage")) is null)
                throw new WhatsAppDispatchException("The WhatsApp template is no longer configured.");
        }
        else if (!open) throw ClosedWindow();
    }

    private object State(Guid id, ClaimsPrincipal user)
    {
        if (store.GetConversation(id) is not { Channel: "WhatsApp" } conversation) throw new KeyNotFoundException();
        if (!Can(conversation, user, "ViewConversation")) throw new UnauthorizedAccessException();
        var contact = Contact(id);
        using var c = database.OpenConnection();
        using var cmd = new NpgsqlCommand("""
            select m.id,w.reply_to_provider_id,e.status,e.last_error,e.provider_message_id
            from studio_messages m left join studio_whatsapp_messages w on w.message_id=m.id
            left join studio_outbound_email e on e.id=m.id and e.delivery_channel='WhatsApp'
            where m.conversation_id=$1 and (w.message_id is not null or e.id is not null) order by m.created_at_utc
            """, c);
        Add(cmd, id);
        using var r = cmd.ExecuteReader();
        List<object> messages = [];
        while (r.Read()) messages.Add(new
        {
            messageId = r.GetGuid(0), replyTo = ReadText(r, 1), status = ReadText(r, 2),
            detail = ReadText(r, 3), providerMessageId = ReadText(r, 4)
        });
        var sender = settings.ByScope(contact.Scope);
        return new
        {
            contact.WindowCloses, messages,
            canSend = sender?.Allows(contact.Number) == true && Can(conversation, user, "ReplyRequester"),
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

    internal sealed record StartRequest(string Number, string? PhoneNumberId = null);
    internal sealed record ComposeSender(string PhoneNumberId, string Label);
}
