using System.Net;
using System.Net.Http.Json;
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
    StudioDatabase database, IHttpClientFactory clients, IChannelSecretResolver secrets) : IExternalMessageChannel
{
    internal const string ClientName = "StudioWhatsApp";
    public MessageChannel Channel => MessageChannel.WhatsApp;

    public Task SendAsync(MessageRecipient recipient, MessageRequest request, Guid notificationId, CancellationToken cancellationToken = default) =>
        DispatchAsync(recipient, request, notificationId, cancellationToken);

    public async Task<Receipt> DispatchAsync(MessageRecipient recipient, MessageRequest request, Guid id, CancellationToken token)
    {
        string number = StudioWhatsAppOptions.Normalize(recipient.Mobile) ?? throw new WhatsAppDispatchException("Invalid WhatsApp recipient.");
        var metadata = request.Metadata;
        var sender = settings.ByScope(metadata?.GetValueOrDefault("WhatsApp.Scope"));
        if (sender is null || metadata is null || !sender.Allows(number))
            throw new WhatsAppDispatchException("This recipient or conversation is unavailable for the configured WhatsApp account.");
        if (Find(sender.Scope, id, number) is { } prior) return Accepted(prior);
        conversations.CheckDispatch(sender, id, number, metadata);
        using var graph = clients.CreateClient(ClientName);
        using var handler = new Submission(this, graph, sender.Scope, id, number, metadata.GetValueOrDefault("WhatsApp.ReplyTo"));
        using var http = new HttpClient(handler, disposeHandler: false) { Timeout = TimeSpan.FromSeconds(35) };
        var transport = new WhatsAppMessageChannel(http, new WhatsAppMessageOptions
        {
            Enabled = true, PhoneNumberId = sender.PhoneNumberId, GraphApiVersion = sender.GraphApiVersion,
            AccessTokenSecretName = sender.AccessTokenSecretName
        }, secrets);
        await transport.SendAsync(recipient with { Mobile = number }, request, id, token);
        return handler.Result ?? throw Uncertain();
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

    private bool TryMarkSubmitting(string scope, Guid id, string number)
    {
        using var c = database.OpenConnection();
        using var cmd = new NpgsqlCommand("""
            insert into studio_whatsapp_dispatch(delivery_id,provider_scope,participant,status)
            values($1,$2,$3,'Submitting') on conflict(delivery_id) do nothing
            """, c);
        Add(cmd, id, scope, number);
        return cmd.ExecuteNonQuery() == 1;
    }

    private void SetResult(Guid id, string status, string? provider = null)
    {
        using var c = database.OpenConnection();
        using var cmd = new NpgsqlCommand("""
            update studio_whatsapp_dispatch set provider_message_id=coalesce(provider_message_id,$3),status=$2
            where delivery_id=$1 and status='Submitting' and ($3::text is null or provider_message_id is null or provider_message_id=$3)
            """, c);
        Add(cmd, id, status, provider);
        cmd.ExecuteNonQuery();
    }

    internal sealed record Receipt(string State, string? ProviderId);
    private static ExternalDeliveryOutcomeUnknownException Uncertain() => new(new InvalidDataException("WhatsApp delivery outcome is uncertain."));
    private static Receipt Accepted(Receipt receipt) => receipt.ProviderId is not null ? receipt :
        receipt.State == "Rejected" ? throw new WhatsAppDispatchException("Meta rejected this WhatsApp message.") : throw Uncertain();

    private sealed class Submission(StudioWhatsAppChannel owner, HttpClient graph, string scope, Guid id, string number, string? replyTo) : HttpMessageHandler
    {
        public Receipt? Result { get; private set; }
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            // Common.Messaging owns the message contract. Add Meta's delivery correlation and reply context.
            var payload = JsonNode.Parse(await request.Content!.ReadAsStringAsync(token))!.AsObject();
            payload["biz_opaque_callback_data"] = id.ToString("D");
            if (ValidMessageId(replyTo)) payload["context"] = new JsonObject { ["message_id"] = replyTo };
            if (payload["template"] is JsonObject template && template["components"] is null) template.Remove("components");
            using var submission = new HttpRequestMessage(HttpMethod.Post, request.RequestUri);
            submission.Headers.Authorization = request.Headers.Authorization;
            submission.Content = JsonContent.Create(payload);
            if (!owner.TryMarkSubmitting(scope, id, number))
            {
                Result = Accepted(owner.Find(scope, id, number) ?? throw Uncertain());
                return new HttpResponseMessage(HttpStatusCode.OK);
            }
            try
            {
                using var response = await graph.SendAsync(submission, token);
                if ((int)response.StatusCode is >= 400 and < 500 && response.StatusCode != HttpStatusCode.RequestTimeout)
                {
                    owner.SetResult(id, "Rejected");
                    throw new WhatsAppDispatchException("Meta rejected this WhatsApp message (HTTP " + (int)response.StatusCode + ").");
                }
                if (!response.IsSuccessStatusCode) throw Uncertain();
                using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync(token));
                string? provider = Text(Array(json.RootElement, "messages").FirstOrDefault(), "id");
                if (!ValidMessageId(provider)) throw Uncertain();
                owner.SetResult(id, "Accepted", provider);
                Result = Accepted(owner.Find(scope, id, number) ?? throw Uncertain());
                return new HttpResponseMessage(HttpStatusCode.OK);
            }
            catch (Exception ex) when (ex is not WhatsAppDispatchException)
            {
                owner.SetResult(id, "Uncertain");
                throw Uncertain();
            }
        }
    }
}
