using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Npgsql;
using System.Text.Json;
using static Aegis.Studio.Web.Messaging.StudioUnifiedMessaging;
using static Aegis.Studio.Web.Messaging.WhatsApp.StudioWhatsAppWebhook;

namespace Aegis.Studio.Web.Messaging.WhatsApp;

internal sealed class StudioWhatsAppInbound(StudioDatabase database, StudioWhatsAppSettings settings,
    StudioWhatsAppConversations conversations, StudioWhatsAppMedia images)
{
    public async Task EnqueueAsync(IReadOnlyList<WhatsAppEvent> events, CancellationToken token)
    {
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        foreach (var item in events.OrderBy(item => item.Scope, StringComparer.Ordinal).ThenBy(item => item.Key, StringComparer.Ordinal))
        {
            using var command = new NpgsqlCommand("""
                insert into studio_whatsapp_events(provider_scope,event_key,kind,participant,payload)
                values($1,$2,$3,$4,$5::jsonb)
                on conflict(provider_scope,event_key) do update
                set payload=studio_whatsapp_events.payload || jsonb_build_object('publicSiteMediaId',excluded.payload->'publicSiteMediaId')
                where studio_whatsapp_events.state='Pending' and studio_whatsapp_events.payload is not null
                  and not(studio_whatsapp_events.payload ? 'publicSiteMediaId') and excluded.payload ? 'publicSiteMediaId'
                """, c, tx);
            Add(command, item.Scope, item.Key, item.Kind, item.Participant, item.Payload.GetRawText());
            await command.ExecuteNonQueryAsync(token);
        }
        await tx.CommitAsync(token);
    }

    public async Task<bool> ProcessNextAsync(CancellationToken token)
    {
        // The transaction owns the row lock until processing finishes. A crash releases it.
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        using var next = new NpgsqlCommand("""
            select provider_scope,event_key,kind,participant,payload::text,attempts from studio_whatsapp_events
            where provider_scope=any($1) and state='Pending' and next_attempt_at<=now()
            order by case when kind='message' then 0 else 1 end,next_attempt_at,received_at
            for update skip locked limit 1
            """, c, tx);
        next.Parameters.AddWithValue(settings.Scopes);
        using var row = await next.ExecuteReaderAsync(token);
        if (!await row.ReadAsync(token)) return false;
        using var payload = JsonDocument.Parse(row.GetString(4));
        var item = new WhatsAppEvent(row.GetString(0), row.GetString(1), row.GetString(2), row.GetString(3), payload.RootElement);
        int attempts = row.GetInt32(5);
        await row.CloseAsync();
        string? failure = null;
        try
        {
            var sender = settings.ByScope(item.Scope);
            if (sender is null || !sender.Allows(item.Participant))
                throw new WhatsAppDispatchException("ParticipantNotApproved");
            if (item.Kind == "message")
            {
                var incoming = ReadIncoming(item, DateTimeOffset.UtcNow);
                var (conversationId, messageId) = Import(sender, item, incoming);
                if (StudioWhatsAppMedia.Supports(incoming.Type))
                    await images.ImportAsync(sender, item, incoming, conversationId, messageId, token,
                        sender.IsSimulation && Text(item.Payload, "simulationMedia") is { } encoded
                            ? Convert.FromBase64String(encoded) : null);
            }
            else if (!ApplyStatus(item)) throw new WhatsAppDispatchException("AwaitingOutboundCorrelation");
        }
        catch (Exception ex) when (!token.IsCancellationRequested)
        {
            failure = ex switch
            {
                WhatsAppDispatchException => ex.Message,
                PostgresException postgres => "PostgreSQL:" + postgres.SqlState,
                _ => ex.GetType().Name
            };
        }
        using var save = new NpgsqlCommand("""
            update studio_whatsapp_events set attempts=case when $3=$6 then attempts else attempts+1 end,
                state=case when $3::text is null then 'Complete' when $3=$6 then 'Pending' when $3=$5 or attempts+1>=12 then 'Failed' else 'Pending' end,
                next_attempt_at=now()+$4 * interval '1 second',
                completed_at=case when $3::text is null then now() else null end,failure_code=$3
            where provider_scope=$1 and event_key=$2
            """, c, tx);
        Add(save, item.Scope, item.Key, failure,
            failure == "MediaPendingAtPublicSite" ? 25 : Math.Min(3600, 5 * (1 << Math.Min(10, attempts))),
            StudioWhatsAppMedia.RejectedCode, "MediaPendingAtPublicSite");
        await save.ExecuteNonQueryAsync(token);
        if (failure is not (null or "MediaPendingAtPublicSite") && item.Kind == "message" &&
            Text(item.Payload, "publicSiteMediaId") is not null &&
            (failure == StudioWhatsAppMedia.RejectedCode || attempts + 1 >= 12))
        {
            var incoming = ReadIncoming(item, DateTimeOffset.UtcNow);
            using var unavailable = new NpgsqlCommand("""
                update studio_messages m set body=$3 from studio_whatsapp_messages w
                where m.id=w.message_id and w.provider_scope=$1 and w.provider_message_id=$2
                  and not(w.metadata ? 'attachmentId')
                """, c, tx);
            Add(unavailable, item.Scope, incoming.Id, incoming.Body + " — attachment unavailable");
            await unavailable.ExecuteNonQueryAsync(token);
        }
        await tx.CommitAsync(token);
        return true;
    }

    public void Maintain()
    {
        using var c = database.OpenConnection();
        using var retention = new NpgsqlCommand("""
            update studio_whatsapp_events set payload=null
            where provider_scope=any($1) and payload is not null and received_at<now()-$2 * interval '1 day'
              and state in ('Complete','Failed')
            """, c);
        Add(retention, settings.Scopes, 30);
        retention.ExecuteNonQuery();

        // Older releases retained incoming image events without saving their attachments.
        using var backfill = new NpgsqlCommand("""
            update studio_whatsapp_events e
            set state='Pending', attempts=0, next_attempt_at=now(), completed_at=null
            from studio_whatsapp_messages m
            where e.provider_scope=$1 and e.provider_scope=m.provider_scope and e.kind='message'
              and e.state='Complete' and e.payload->'message'->>'type' in ('image','audio','video','document')
              and (cardinality($2::text[])=0 or e.participant=any($2))
              and e.event_key='message:'||m.provider_message_id and not (m.metadata ? 'attachmentId')
            """, c);
        foreach (var sender in settings.Senders)
        {
            backfill.Parameters.Clear();
            Add(backfill, sender.Scope, sender.AllowedParticipants);
            backfill.ExecuteNonQuery();
        }
    }

    public void RetryFailed()
    {
        using var c = database.OpenConnection();
        using var cmd = new NpgsqlCommand("""
            update studio_whatsapp_events set attempts=0,state='Pending',next_attempt_at=now(),failure_code=null
            where provider_scope=any($1) and state='Failed' and payload is not null
            """, c);
        cmd.Parameters.AddWithValue(settings.Scopes);
        cmd.ExecuteNonQuery();
    }

    public object Failures()
    {
        using var c = database.OpenConnection();
        using var cmd = new NpgsqlCommand("""
            select kind,failure_code,count(*) from studio_whatsapp_events where provider_scope=any($1) and state='Failed'
            group by kind,failure_code order by kind,failure_code
            """, c);
        cmd.Parameters.AddWithValue(settings.Scopes);
        using var r = cmd.ExecuteReader();
        List<object> rows = [];
        while (r.Read()) rows.Add(new { kind = r.GetString(0), code = r.GetString(1), count = r.GetInt64(2) });
        return rows;
    }

    private (Guid ConversationId, Guid MessageId) Import(StudioWhatsAppOptions sender, WhatsAppEvent item, WhatsAppIncoming incoming)
    {
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        Guid conversation = conversations.GetOrCreate(c, tx, sender, item.Participant, incoming.Name, incoming.Sender, incoming.At);
        if (Text(Field(Field(item.Payload, "message"), "referral"), "ctwa_clid") is { Length: > 0 })
        {
            using var referral = new NpgsqlCommand("""
                update studio_whatsapp_contacts set last_free_entry_at=greatest(last_free_entry_at,$2)
                where conversation_id=$1
                """, c, tx);
            Add(referral, conversation, incoming.At);
            referral.ExecuteNonQuery();
        }
        using var prior = new NpgsqlCommand("""
            select m.conversation_id,m.id from studio_whatsapp_messages w join studio_messages m on m.id=w.message_id
            where w.provider_scope=$1 and w.provider_message_id=$2
            """, c, tx);
        Add(prior, item.Scope, incoming.Id);
        using var existing = prior.ExecuteReader();
        if (existing.Read())
        {
            var match = (existing.GetGuid(0), existing.GetGuid(1));
            existing.Close();
            tx.Commit();
            return match;
        }
        existing.Close();

        Guid message = Guid.NewGuid();
        using var insert = new NpgsqlCommand("""
            with created as (
                insert into studio_messages(id,conversation_id,author_display_name,visibility,body,created_at_utc,external_message_id)
                values($1,$2,$3,'External',$4,$5,$6) returning id
            )
            insert into studio_whatsapp_messages(message_id,provider_scope,provider_message_id,provider_type,reply_to_provider_id,metadata)
            select id,$7,$6,$8,$9,$10::jsonb from created
            """, c, tx);
        string body = Text(item.Payload, "publicSiteMediaId") is not null ? incoming.Body + " — attachment pending" : incoming.Body;
        Add(insert, message, conversation, incoming.Name, body, incoming.At, incoming.Id, item.Scope,
            incoming.Type, incoming.ReplyTo, JsonSerializer.Serialize(new
            {
                sender = incoming.Sender, recipient = item.Participant, phoneNumberId = sender.PhoneNumberId,
                messagingAccountId = sender.MessagingAccountId, businessScopedUserId = incoming.BusinessScopedUserId
            }));
        insert.ExecuteNonQuery();
        tx.Commit();
        return (conversation, message);
    }

    private bool ApplyStatus(WhatsAppEvent item)
    {
        string? provider = Text(item.Payload, "id");
        string? state = Text(item.Payload, "status");
        string? opaque = Text(item.Payload, "biz_opaque_callback_data");
        Guid? callback = Guid.TryParseExact(opaque, "D", out Guid id) ? id : null;
        DateTimeOffset at = Timestamp(item.Payload, DateTimeOffset.UtcNow);
        string status = state switch { "read" => "Read", "delivered" => "Delivered", "failed" => "Failed", _ => "Sent" };

        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        using var find = new NpgsqlCommand("""
            select delivery_id,status,status_at from studio_whatsapp_dispatch
            where provider_scope=$1 and participant=$2 and
                (provider_message_id=$3 or (delivery_id=$4::uuid and provider_message_id is null and status in ('Submitting','Uncertain')))
            for update
            """, c, tx);
        Add(find, item.Scope, item.Participant, provider, callback);
        using var r = find.ExecuteReader();
        if (!r.Read()) return false;
        Guid delivery = r.GetGuid(0);
        string previous = r.GetString(1);
        DateTimeOffset previousAt = r.GetFieldValue<DateTimeOffset>(2);
        r.Close();
        if (previous == "Read" && status != "Read" ||
            previous == "Delivered" && status is "Sent" or "Failed" ||
            previous == "Failed" && status == "Sent" ||
            previous == "Sent" && status == "Failed" && at < previousAt)
        {
            tx.Commit();
            return true;
        }

        using var update = new NpgsqlCommand("""
            with recorded as (
                update studio_whatsapp_dispatch set provider_message_id=$2,status=$3,status_at=greatest(status_at,$4)
                where delivery_id=$1 returning delivery_id
            )
            update studio_outbound_email e set status=$3,provider_message_id=$2,
                provider_accepted_at_utc=coalesce(e.provider_accepted_at_utc,now()),
                last_error=case when $3='Failed' then 'WhatsAppDeliveryFailed' end,
                lease_id=null,lease_until_utc=null,next_attempt_at_utc=null
            from recorded where e.id=recorded.delivery_id and e.delivery_channel='WhatsApp' and e.status<>'Sending'
            """, c, tx);
        Add(update, delivery, provider, status, at);
        update.ExecuteNonQuery();
        var pricing = Field(item.Payload, "pricing");
        StudioWhatsAppBudget.Observe(c, tx, delivery, item.Scope, status, pricing);
        if (status is "Delivered" or "Read" && Text(pricing, "type") == "free_entry_point")
        {
            using var grant = new NpgsqlCommand("""
                update studio_whatsapp_contacts set free_entry_until=$3+interval '72 hours'
                where provider_scope=$1 and participant=$2 and last_free_entry_at<=$3
                  and last_free_entry_at>$3-interval '24 hours'
                  and (free_entry_until is null or free_entry_until<last_free_entry_at)
                """, c, tx);
            Add(grant, item.Scope, item.Participant, at);
            grant.ExecuteNonQuery();
        }
        tx.Commit();
        return true;
    }
}

internal sealed class StudioWhatsAppWorker(StudioDatabase database, StudioWhatsAppInbound inbound,
    ILogger<StudioWhatsAppWorker> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        DateTimeOffset maintainAfter = DateTimeOffset.MinValue;
        while (!stoppingToken.IsCancellationRequested)
        {
            bool more = false;
            try
            {
                using var operation = DemoMaintenance.TryEnterOperation(database);
                if (operation is not null)
                {
                    if (DateTimeOffset.UtcNow >= maintainAfter)
                    {
                        inbound.Maintain();
                        maintainAfter = DateTimeOffset.UtcNow.AddHours(1);
                    }
                    more = await inbound.ProcessNextAsync(stoppingToken);
                }
            }
            catch (Exception ex) when (!stoppingToken.IsCancellationRequested)
            {
                logger.LogWarning("WhatsApp worker operation failed ({ErrorType}).", ex.GetType().Name);
            }
            if (!more) await Task.Delay(TimeSpan.FromSeconds(2), stoppingToken);
        }
    }
}
