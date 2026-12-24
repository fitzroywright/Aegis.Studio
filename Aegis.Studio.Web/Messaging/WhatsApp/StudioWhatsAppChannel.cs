using System.Net;
using System.Net.Http.Json;
using System.Net.Http.Headers;
using System.Text.Json;
using System.Text.Json.Nodes;
using Aegis.Studio.Web.Persistence;
using Common.Messaging;
using Common.Messaging.Channels.WhatsApp;
using Npgsql;
using static Aegis.Studio.Web.Messaging.StudioUnifiedMessaging;
using static Aegis.Studio.Web.Messaging.WhatsApp.StudioWhatsAppWebhook;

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
        using var handler = new Submission(this, graph, sender, id, number, request.Body, metadata, category, dispatch);
        using var http = new HttpClient(handler, disposeHandler: false) { Timeout = TimeSpan.FromSeconds(35) };
        var transport = new WhatsAppMessageChannel(http, new WhatsAppMessageOptions
        {
            Enabled = true, PhoneNumberId = sender.PhoneNumberId, GraphApiVersion = sender.GraphApiVersion,
            AccessTokenSecretName = sender.AccessTokenSecretName
        }, secrets);
        await transport.SendAsync(recipient with { Mobile = number }, request, id, token);
        return handler.Result ?? throw Uncertain();
    }

    private StudioWhatsAppConversations.DispatchContext CheckCurrent(StudioWhatsAppOptions sender,
        Guid id, string number, IReadOnlyDictionary<string, string> metadata) =>
        conversations.CheckDispatch(sender, id, number, metadata);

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

    private async Task SetMediaAsync(HttpClient graph, HttpRequestMessage request, JsonObject payload,
        StudioWhatsAppOptions sender, Guid attachmentId, Guid conversation, string? caption, bool voice,
        string? templateHeader, CancellationToken token)
    {
        var loader = media ?? throw new WhatsAppDispatchException("WhatsApp media storage is unavailable.");
        var (file, format, bytes) = await loader.LoadOutboundAsync(attachmentId, conversation, voice, token);
        if (payload["template"] is JsonObject && (voice || templateHeader != format.Type))
            throw new WhatsAppDispatchException("The approved template and the attached media no longer match.");
        using var upload = new HttpRequestMessage(HttpMethod.Post, $"https://graph.facebook.com/{sender.GraphApiVersion}/{sender.PhoneNumberId}/media");
        upload.Headers.Authorization = request.Headers.Authorization;
        using var multipart = new MultipartFormDataContent();
        multipart.Add(new StringContent("whatsapp"), "messaging_product");
        var binary = new ByteArrayContent(bytes);
        binary.Headers.ContentType = new MediaTypeHeaderValue(format.Mime);
        string name = StudioWhatsAppMedia.SafeName(file.FileName, format.Extension, format.Type);
        multipart.Add(binary, "file", name);
        upload.Content = multipart;
        using var response = await graph.SendAsync(upload, HttpCompletionOption.ResponseHeadersRead, token);
        if ((int)response.StatusCode is >= 400 and < 500 && response.StatusCode is not (HttpStatusCode.RequestTimeout or HttpStatusCode.TooManyRequests))
            throw new WhatsAppDispatchException("Meta rejected the WhatsApp media upload.");
        response.EnsureSuccessStatusCode();
        await using var body = await response.Content.ReadAsStreamAsync(token);
        byte[] buffer = new byte[4096];
        int length = await body.ReadAtLeastAsync(buffer, buffer.Length, false, token);
        if (length == buffer.Length) throw new InvalidDataException("Unexpected Meta upload response.");
        using var result = JsonDocument.Parse(buffer.AsMemory(0, length));
        string? external = Text(result.RootElement, "id");
        if (!StudioWhatsAppOptions.IsMetaId(external)) throw new InvalidDataException("Meta media identifier missing.");

        var content = new JsonObject { ["id"] = external };
        if (format.Type == "document") content["filename"] = name;
        if (payload["template"] is JsonObject template)
        {
            var components = template["components"] as JsonArray ?? [];
            components.Insert(0, new JsonObject
            {
                ["type"] = "header", ["parameters"] = new JsonArray(new JsonObject
                { ["type"] = format.Type, [format.Type] = content })
            });
            if (template["components"] is null) template["components"] = components;
            return;
        }
        if (voice) content["voice"] = true;
        if (format.Type != "audio" && !string.IsNullOrWhiteSpace(caption)) content["caption"] = caption;
        payload.Remove("text");
        payload["type"] = format.Type;
        payload[format.Type] = content;
    }

    private void SetResult(Guid id, string scope, string status, string? provider = null)
    {
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        using var cmd = new NpgsqlCommand("""
            update studio_whatsapp_dispatch set provider_message_id=coalesce(provider_message_id,$3),status=$2
            where delivery_id=$1 and status='Submitting' and ($3::text is null or provider_message_id is null or provider_message_id=$3)
            """, c, tx);
        Add(cmd, id, status, provider);
        if (cmd.ExecuteNonQuery() == 1 && status == "Rejected")
            StudioWhatsAppBudget.Observe(c, tx, id, scope, status, default);
        tx.Commit();
    }

    internal sealed record Receipt(string State, string? ProviderId);
    private static ExternalDeliveryOutcomeUnknownException Uncertain() => new(new InvalidDataException("WhatsApp delivery outcome is uncertain."));
    private static Receipt Accepted(Receipt receipt) => receipt.ProviderId is not null ? receipt :
        receipt.State == "Rejected" ? throw new WhatsAppDispatchException("Meta rejected this WhatsApp message.") : throw Uncertain();

    private sealed class Submission(StudioWhatsAppChannel owner, HttpClient graph, StudioWhatsAppOptions sender, Guid id, string number,
        string? body, IReadOnlyDictionary<string, string> metadata, string category, StudioWhatsAppConversations.DispatchContext dispatch) : HttpMessageHandler
    {
        public Receipt? Result { get; private set; }
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            // Common.Messaging owns the message contract. Add Meta's delivery correlation and reply context.
            var payload = JsonNode.Parse(await request.Content!.ReadAsStringAsync(token))!.AsObject();
            payload["biz_opaque_callback_data"] = id.ToString("D");
            string? replyTo = metadata.GetValueOrDefault("WhatsApp.ReplyTo");
            if (ValidMessageId(replyTo)) payload["context"] = new JsonObject { ["message_id"] = replyTo };
            if (payload["template"] is JsonObject template && template["components"] is null) template.Remove("components");
            var freeEntryUntil = dispatch.FreeEntryUntil;
            if (Guid.TryParse(metadata.GetValueOrDefault("WhatsApp.AttachmentId"), out Guid attachment))
            {
                await owner.SetMediaAsync(graph, request, payload, sender, attachment, dispatch.ConversationId,
                    metadata.ContainsKey("WhatsApp.NoCaption") ? null : body, metadata.ContainsKey("WhatsApp.Voice"),
                    sender.ApprovedTemplate(metadata.GetValueOrDefault("WhatsAppTemplateName"),
                        metadata.GetValueOrDefault("WhatsAppTemplateLanguage"))?.HeaderType, token);
                // An upload can take long enough for the customer's reply window to close.
                freeEntryUntil = owner.CheckCurrent(sender, id, number, metadata).FreeEntryUntil;
            }
            using var submission = new HttpRequestMessage(HttpMethod.Post, request.RequestUri);
            submission.Headers.Authorization = request.Headers.Authorization;
            submission.Content = JsonContent.Create(payload);
            if (!owner.TryMarkSubmitting(sender.Scope, id, number, category, freeEntryUntil))
            {
                Result = Accepted(owner.Find(sender.Scope, id, number) ?? throw Uncertain());
                return new HttpResponseMessage(HttpStatusCode.OK);
            }
            try
            {
                using var response = await graph.SendAsync(submission, token);
                if ((int)response.StatusCode is >= 400 and < 500 && response.StatusCode != HttpStatusCode.RequestTimeout)
                {
                    owner.SetResult(id, sender.Scope, "Rejected");
                    throw new WhatsAppDispatchException("Meta rejected this WhatsApp message (HTTP " + (int)response.StatusCode + ").");
                }
                if (!response.IsSuccessStatusCode) throw Uncertain();
                using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync(token));
                string? provider = Text(Array(json.RootElement, "messages").FirstOrDefault(), "id");
                if (!ValidMessageId(provider)) throw Uncertain();
                owner.SetResult(id, sender.Scope, "Accepted", provider);
                Result = Accepted(owner.Find(sender.Scope, id, number) ?? throw Uncertain());
                return new HttpResponseMessage(HttpStatusCode.OK);
            }
            catch (Exception ex) when (ex is not WhatsAppDispatchException)
            {
                owner.SetResult(id, sender.Scope, "Uncertain");
                throw Uncertain();
            }
        }
    }
}
