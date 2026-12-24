using System.Text.Json;
using Aegis.Studio.Domain.Bookings;
using Aegis.Studio.Web.Email;
using Aegis.Studio.Web.Persistence;
using Npgsql;

namespace Aegis.Studio.Web.FrontDesk;

public sealed record FrontDeskIntake(Guid? ConversationId, Guid? JobId, DateTimeOffset? ReceivedAtUtc, string Source, StudioSystemMessage? SystemMessage = null);
public sealed record FrontDeskEnquiry(Guid Id, Guid WorkspaceId, string Subject, string ContactName,
    string ContactAddress, string Channel, DateTimeOffset CreatedAtUtc, long IncomingMessageCount, bool CanDismiss);
public sealed record FrontDeskEnquiryDismissal(long IncomingMessageCount);
public sealed record FrontDeskReceivedRange(DateOnly? From, DateOnly? To)
{
    public bool Includes(DateTimeOffset? timestamp, TimeZoneInfo zone) => timestamp.HasValue
        && (!From.HasValue || DateOnly.FromDateTime(TimeZoneInfo.ConvertTime(timestamp.Value, zone).DateTime) >= From)
        && (!To.HasValue || DateOnly.FromDateTime(TimeZoneInfo.ConvertTime(timestamp.Value, zone).DateTime) <= To);

    public static FrontDeskReceivedRange Resolve(string? preset, DateOnly? from, DateOnly? to, DateTimeOffset now, TimeZoneInfo zone)
    {
        var today = DateOnly.FromDateTime(TimeZoneInfo.ConvertTime(now, zone).DateTime);
        var range = preset switch
        {
            null or "" or "any" => new FrontDeskReceivedRange(null, null),
            "today" => new(today, today), "yesterday" => new(today.AddDays(-1), today.AddDays(-1)),
            "7days" => new(today.AddDays(-6), today), "30days" => new(today.AddDays(-29), today),
            "month" => new(new(today.Year, today.Month, 1), new DateOnly(today.Year,today.Month,1).AddMonths(1).AddDays(-1)),
            "custom" when from.HasValue && to.HasValue => new(from, to),
            _ => throw new ArgumentException("Choose a received date filter; custom ranges require From and To dates.")
        };
        if (range.From > range.To) throw new ArgumentException("From must be on or before To.");
        return range;
    }
}

public sealed class FrontDeskIntakeStore(StudioDatabase database)
{
    private const string WhatsAppSource = "WhatsApp";
    public static IReadOnlyList<string> SelectableSources { get; } = [.. BookingSources.Selectable, WhatsAppSource];

    private const string IncomingMessageCount = """
        (select count(*) from studio_messages m where m.conversation_id=c.id and m.visibility='External'
            and (m.external_message_id is not null or m.author_user_name is null))
        """;

    private const string CanDismissEnquiry = """
        c.workspace_id=any($1) and c.job_id is null and not c.is_closed
        and not exists (select 1 from studio_frontdesk_requests f
            where f.status<>'Cancelled' and f.payload->>'conversationId'=c.id::text)
        """;

    public void EnsureSchema()
    {
        using var connection = database.OpenConnection();
        using var command = new NpgsqlCommand("""
            create table if not exists studio_frontdesk_dismissed_enquiries (
                conversation_id uuid primary key references studio_conversations(id) on delete cascade,
                incoming_message_count bigint not null,
                dismissed_by text not null,
                dismissed_at_utc timestamptz not null default now());
            create table if not exists studio_frontdesk_dismissed_system_messages (
                message_id uuid primary key references studio_system_message_classifications(message_id) on delete cascade,
                dismissed_by text not null,
                dismissed_at_utc timestamptz not null default now());
            """, connection);
        command.ExecuteNonQuery();
    }

    public IReadOnlyList<FrontDeskEnquiry> ListEnquiries(Guid[] workspaces)
    {
        using var connection = database.OpenConnection();
        using var command = new NpgsqlCommand($"""
            select c.id,c.workspace_id,c.subject,c.contact_name,c.contact_address,c.channel,c.created_at_utc,
                case when c.workspace_id=any($1) then incoming.message_count else 0 end,
                ({CanDismissEnquiry}) as can_dismiss
            from studio_conversations c
            left join studio_frontdesk_dismissed_enquiries d on d.conversation_id=c.id
            cross join lateral (select {IncomingMessageCount} as message_count) incoming
            where c.job_id is null and not c.is_closed
                and d.incoming_message_count is distinct from incoming.message_count
                and (c.channel<>'Email' or not exists (
                    select 1 from studio_inbound_email_messages e join studio_system_message_classifications s on s.message_id=e.id
                    where e.thread_id=c.id and s.classification is not null)
                or exists (
                    select 1 from studio_inbound_email_messages e left join studio_system_message_classifications s on s.message_id=e.id
                    where e.thread_id=c.id and s.classification is null))
            order by c.created_at_utc desc
            """, connection);
        command.Parameters.AddWithValue(workspaces);
        using var reader = command.ExecuteReader();
        var enquiries = new List<FrontDeskEnquiry>();
        while (reader.Read())
            enquiries.Add(new FrontDeskEnquiry(reader.GetGuid(0), reader.GetGuid(1), reader.GetString(2),
                reader.GetString(3), reader.GetString(4), reader.GetString(5), reader.GetFieldValue<DateTimeOffset>(6),
                reader.GetInt64(7), reader.GetBoolean(8)));
        return enquiries;
    }

    public bool DismissEnquiry(Guid id, Guid[] workspaces, long incomingMessageCount, string actor)
    {
        using var connection = database.OpenConnection();
        using var command = new NpgsqlCommand($"""
            insert into studio_frontdesk_dismissed_enquiries(conversation_id,incoming_message_count,dismissed_by)
            select c.id,$3,$4 from studio_conversations c
            where c.id=$2 and ({CanDismissEnquiry}) and {IncomingMessageCount}=$3
            on conflict(conversation_id) do update set incoming_message_count=excluded.incoming_message_count,
                dismissed_by=excluded.dismissed_by,dismissed_at_utc=now()
            """, connection);
        command.Parameters.AddWithValue(workspaces);
        command.Parameters.AddWithValue(id);
        command.Parameters.AddWithValue(incomingMessageCount);
        command.Parameters.AddWithValue(actor);
        return command.ExecuteNonQuery() != 0;
    }

    public void DismissSystemMessage(Guid id, string actor)
    {
        using var connection = database.OpenConnection();
        using var command = new NpgsqlCommand("""
            insert into studio_frontdesk_dismissed_system_messages(message_id,dismissed_by)
            select message_id,$2 from studio_system_message_classifications
            where message_id=$1 and classification is not null
            on conflict(message_id) do nothing
            """, connection);
        command.Parameters.AddWithValue(id);
        command.Parameters.AddWithValue(actor);
        command.ExecuteNonQuery();
    }

    private HashSet<Guid> DismissedSystemMessages(StudioSystemMessage[] messages)
    {
        if (messages.Length == 0) return [];
        using var connection = database.OpenConnection();
        using var command = new NpgsqlCommand("""
            select message_id from studio_frontdesk_dismissed_system_messages where message_id=any($1)
            """, connection);
        command.Parameters.AddWithValue(messages.Select(message => message.Id).ToArray());
        using var reader = command.ExecuteReader();
        var dismissed = new HashSet<Guid>();
        while (reader.Read()) dismissed.Add(reader.GetGuid(0));
        return dismissed;
    }

    public static string Source(string? channel, string? payload)
    {
        if (string.Equals(channel, WhatsAppSource, StringComparison.OrdinalIgnoreCase)) return WhatsAppSource;
        if (payload is not null)
        {
            using var json = JsonDocument.Parse(payload);
            var root = json.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return BookingSources.Normalize(channel);
            // A conversion retains the original enquiry channel, including Unknown.
            if (root.TryGetProperty("conversationId", out var id) && id.ValueKind == JsonValueKind.String)
                return BookingSources.Normalize(channel);
            if (root.TryGetProperty("source", out var source) && source.ValueKind == JsonValueKind.String)
                return BookingSources.Normalize(source.GetString());
            if (root.TryGetProperty("bookingSource", out var provider) && provider.ValueKind == JsonValueKind.String)
            {
                return BookingSources.Normalize(provider.GetString());
            }
            // A generated booking conversation may use Email only as its transport.
            // Its provider namespace is not evidence of the original business source.
            return "Unknown";
        }
        return BookingSources.Normalize(channel);
    }

    public IReadOnlyList<FrontDeskIntake> List(string? received, DateOnly? from, DateOnly? to, string? source, TimeZoneInfo zone, DateTimeOffset now, StudioSystemMessage[]? systemMessages = null)
    {
        var range = FrontDeskReceivedRange.Resolve(received, from, to, now, zone);
        if (!string.IsNullOrEmpty(source) && !SelectableSources.Contains(source, StringComparer.Ordinal))
            throw new ArgumentException("Choose a supported intake source.");
        using var connection = database.OpenConnection();
        using var command = new NpgsqlCommand("""
            select c.id,j.id,
                case when c.channel='Email' then least(c.created_at_utc,
                    (select min(m.created_at_utc) from studio_messages m where m.conversation_id=c.id and m.visibility='External'))
                    else c.created_at_utc end,
                c.channel, r.payload::text
            from studio_conversations c
            left join studio_jobs j on j.conversation_id=c.id
            left join lateral (select payload from studio_frontdesk_requests f where f.job_id=j.id order by f.created_at_utc limit 1) r on true
            where not c.is_closed or j.id is not null
            """, connection);
        using var reader = command.ExecuteReader();
        var result = new List<FrontDeskIntake>();
        while (reader.Read())
        {
            var entry = new FrontDeskIntake(reader.GetGuid(0), reader.IsDBNull(1) ? null : reader.GetGuid(1),
                reader.IsDBNull(2) ? null : reader.GetFieldValue<DateTimeOffset>(2),
                Source(reader.IsDBNull(3) ? null : reader.GetString(3), reader.IsDBNull(4) ? null : reader.GetString(4)));
            if (!string.IsNullOrEmpty(source) && source != entry.Source) continue;
            if ((range.From.HasValue || range.To.HasValue) && !range.Includes(entry.ReceivedAtUtc, zone)) continue;
            result.Add(entry);
        }
        reader.Close();
        if (systemMessages is { Length: > 0 } && (string.IsNullOrEmpty(source) || source == "Email"))
        {
            var dismissed = DismissedSystemMessages(systemMessages);
            result.AddRange(systemMessages.Where(message => !dismissed.Contains(message.Id) && range.Includes(message.ReceivedAtUtc, zone))
                .Select(message => new FrontDeskIntake(null,null,message.ReceivedAtUtc,"Email",message)));
        }
        return result.OrderBy(x => x.ReceivedAtUtc is null).ThenByDescending(x => x.ReceivedAtUtc).ThenBy(x => x.ConversationId).ToArray();
    }
}
