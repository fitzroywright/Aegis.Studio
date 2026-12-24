using System.Net;
using System.Text.Json;
using Aegis.Studio.Web.Persistence;
using Common.Messaging;
using Common.Messaging.Channels.WhatsApp;
using Npgsql;
using static Aegis.Studio.Web.Messaging.StudioUnifiedMessaging;

namespace Aegis.Studio.Web.Messaging.WhatsApp;

internal sealed class StudioWhatsAppChannel(StudioWhatsAppSettings settings, StudioWhatsAppConversations conversations,
    StudioDatabase database, IHttpClientFactory clients, IChannelSecretResolver secrets,
    StudioWhatsAppBudget budget, StudioWhatsAppMedia? media = null) : IExternalMessageChannel
{
    internal const string ClientName = "StudioWhatsApp";
    public MessageChannel Channel => MessageChannel.WhatsApp;
    internal bool RealEnabled => settings.RealEnabled;

    public Task SendAsync(MessageRecipient recipient, MessageRequest request, Guid notificationId, CancellationToken cancellationToken = default) =>
        DispatchAsync(recipient, request, notificationId, cancellationToken);

    public async Task<Receipt> DispatchAsync(MessageRecipient recipient, MessageRequest request, Guid id, CancellationToken token)
    {
        string number = StudioWhatsAppOptions.Normalize(recipient.Mobile) ?? throw new WhatsAppDispatchException("Invalid WhatsApp recipient.");
        var metadata = request.Metadata;
        var sender = metadata is null ? null : conversations.ResolveSender(id, metadata);
        if (sender is null || metadata is null || !sender.Allows(number))
            throw new WhatsAppDispatchException("This recipient or conversation is unavailable for the configured WhatsApp account.");
        if (Find(sender.Scope, id, number) is { } prior) return Accepted(prior);
        var dispatch = conversations.CheckDispatch(sender, id, number, metadata);
        string category = sender.ApprovedTemplate(metadata.GetValueOrDefault("WhatsAppTemplateName"),
            metadata.GetValueOrDefault("WhatsAppTemplateLanguage"))?.Category ?? "service";
        if (sender.IsSimulation)
        {
            if (!TryMarkSubmitting(sender.Scope, id, number, category, null, simulated: true))
                return Accepted(Find(sender.Scope, id, number) ?? throw Uncertain());
            SetResult(id, sender.Scope, "Accepted", "wamid.simulated." + id.ToString("N"));
            return Accepted(Find(sender.Scope, id, number) ?? throw Uncertain());
        }
        using var graph = clients.CreateClient(ClientName);
        var transport = new WhatsAppMessageChannel(graph, sender.TransportOptions(), secrets);
        WhatsAppMediaReference? attachment = null;
        if (Guid.TryParse(metadata.GetValueOrDefault("WhatsApp.AttachmentId"), out Guid attachmentId))
            attachment = await UploadAttachmentAsync(transport, sender, attachmentId, dispatch.ConversationId, request.Body, metadata, token);

        string? replyTo = metadata.GetValueOrDefault("WhatsApp.ReplyTo");
        var submission = new WhatsAppSubmission(WhatsAppMessageChannel.IsMessageId(replyTo) ? replyTo : null, id.ToString("D"), attachment);
        var result = await transport.SubmitAsync(recipient with { Mobile = number }, request, submission, () =>
        {
            // Media preparation or credential resolution may outlast the messaging window.
            var current = conversations.CheckDispatch(sender, id, number, metadata);
            return TryMarkSubmitting(sender.Scope, id, number, category, current.FreeEntryUntil);
        }, token);

        switch (result.Outcome)
        {
            case WhatsAppSubmissionOutcome.Accepted:
                SetResult(id, sender.Scope, "Accepted", result.MessageId);
                break;
            case WhatsAppSubmissionOutcome.Rejected:
                SetResult(id, sender.Scope, "Rejected");
                throw new WhatsAppDispatchException($"Meta rejected this WhatsApp message (HTTP {(int)result.StatusCode!.Value}).");
            case WhatsAppSubmissionOutcome.Uncertain:
                SetResult(id, sender.Scope, "Uncertain");
                throw Uncertain();
        }
        return Accepted(Find(sender.Scope, id, number) ?? throw Uncertain());
    }

    internal bool QueueStaff(Guid id, string userName, string? destination, string subject, string body, IConfiguration configuration)
    {
        var sender = settings.Senders.FirstOrDefault(candidate => !candidate.IsSimulation);
        var template = sender?.ApprovedTemplate(configuration["Messaging:WhatsApp:StaffTemplateName"],
            configuration["Messaging:WhatsApp:StaffTemplateLanguage"] ?? "en_US");
        if (sender is null || template is null || template.HeaderType is not null || template.BodyParameters > 1)
            throw new WhatsAppDispatchException("Configure an approved WhatsApp staff notification template.");
        if (StudioWhatsAppOptions.Normalize(destination) is not string number || !sender.Allows(number)) return false;

        var metadata = new Dictionary<string, string>
        {
            ["WhatsApp.Scope"] = sender.Scope,
            ["WhatsAppTemplateName"] = template.Name,
            ["WhatsAppTemplateLanguage"] = template.Language,
            ["WhatsAppTemplateParameters"] = template.BodyParameters == 1
                ? StudioWhatsAppConversations.TemplateText($"{subject}: {body}") : ""
        };
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        LockRequest(c, tx, "whatsapp-notification:" + id);
        using var insert = new NpgsqlCommand("""
            insert into studio_outbound_email(id,conversation_id,from_address,to_address,subject,body,status,created_at_utc,
                kind,sent_by_user_name,sending_identity_type,delivery_channel,delivery_metadata)
            select $1,null,$2,$3,$4,$5,'Pending',now(),'StaffWhatsApp','Studio','Provider','WhatsApp',$6::jsonb
            where exists(select 1 from studio_notifications n join studio_user_profiles p
                on lower(p.user_name)=lower(n.user_name) where n.id=$1 and lower(p.user_name)=lower($7)
                and n.channel='WhatsApp' and p.whatsapp_enabled and studio_crm_normalize_phone(p.whatsapp_mobile)=substring($3 from 2)
                and not exists(select 1 from studio_employees e where lower(e.user_name)=lower(p.user_name) and not e.is_active))
            on conflict(id) do nothing
            """, c, tx);
        Add(insert, id, sender.PhoneNumberId, number, subject, body, JsonSerializer.Serialize(metadata), userName);
        insert.ExecuteNonQuery();
        using var update = new NpgsqlCommand("""
            update studio_notifications set status='Queued',last_error=null where id=$1
            and exists(select 1 from studio_outbound_email where id=$1 and kind='StaffWhatsApp')
            """, c, tx);
        Add(update, id);
        bool queued = update.ExecuteNonQuery() == 1;
        tx.Commit();
        return queued;
    }

    private Receipt? Find(string scope, Guid id, string number)
    {
        using var c = database.OpenConnection();
        using var cmd = new NpgsqlCommand("""
            select status,provider_message_id from studio_whatsapp_dispatch
            where delivery_id=$1 and provider_scope=$2 and participant=$3
            """, c);
        Add(cmd, id, scope, number);
        using var r = cmd.ExecuteReader();
        return r.Read() ? new(r.GetString(0), r.IsDBNull(1) ? null : r.GetString(1)) : null;
    }

    private bool TryMarkSubmitting(string scope, Guid id, string number, string category, DateTimeOffset? freeEntryUntil, bool simulated = false)
    {
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        using var cmd = new NpgsqlCommand("""
            insert into studio_whatsapp_dispatch(delivery_id,provider_scope,participant,status)
            values($1,$2,$3,'Submitting') on conflict(delivery_id) do nothing
            """, c, tx);
        Add(cmd, id, scope, number);
        if (cmd.ExecuteNonQuery() != 1) return false;
        budget.Reserve(c, tx, id, scope, number, category, simulated, freeEntryUntil);
        tx.Commit();
        return true;
    }

    private async Task<WhatsAppMediaReference> UploadAttachmentAsync(WhatsAppMessageChannel transport,
        StudioWhatsAppOptions sender, Guid attachmentId, Guid conversation, string? body,
        IReadOnlyDictionary<string, string> metadata, CancellationToken token)
    {
        var loader = media ?? throw new WhatsAppDispatchException("WhatsApp media storage is unavailable.");
        bool voice = metadata.ContainsKey("WhatsApp.Voice");
        var (file, format, bytes) = await loader.LoadOutboundAsync(attachmentId, conversation, voice, token);
        var template = sender.ApprovedTemplate(metadata.GetValueOrDefault("WhatsAppTemplateName"),
            metadata.GetValueOrDefault("WhatsAppTemplateLanguage"));
        if (template is not null && (voice || template.HeaderType != format.Type))
            throw new WhatsAppDispatchException("The approved template and the attached media no longer match.");

        string name = StudioWhatsAppMedia.SafeName(file.FileName, format.Extension, format.Type);
        string? caption = metadata.ContainsKey("WhatsApp.NoCaption") ? null : body;
        try
        {
            string external = await transport.UploadMediaAsync(name, format.Mime, bytes, token);
            return new(external, Enum.Parse<WhatsAppMediaKind>(format.Type, ignoreCase: true), name, caption, voice);
        }
        catch (HttpRequestException ex) when (ex.StatusCode is { } status && (int)status is >= 400 and < 500 &&
            status is not (HttpStatusCode.RequestTimeout or HttpStatusCode.TooManyRequests))
        {
            throw new WhatsAppDispatchException("Meta rejected the WhatsApp media upload.");
        }
    }

    private void SetResult(Guid id, string scope, string status, string? provider = null)
    {
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        using var cmd = new NpgsqlCommand("""
            update studio_whatsapp_dispatch set provider_message_id=coalesce(provider_message_id,$3),status=$2
            where delivery_id=$1 and provider_scope=$4 and status='Submitting'
              and ($3::text is null or provider_message_id is null or provider_message_id=$3)
            """, c, tx);
        Add(cmd, id, status, provider, scope);
        if (cmd.ExecuteNonQuery() == 1 && status == "Rejected")
            StudioWhatsAppBudget.Observe(c, tx, id, scope, status, default);
        tx.Commit();
    }

    internal sealed record Receipt(string State, string? ProviderId);
    private static ExternalDeliveryOutcomeUnknownException Uncertain() => new(new InvalidDataException("WhatsApp delivery outcome is uncertain."));
    private static Receipt Accepted(Receipt receipt) => receipt.ProviderId is not null ? receipt :
        receipt.State == "Rejected" ? throw new WhatsAppDispatchException("Meta rejected this WhatsApp message.") : throw Uncertain();
}
