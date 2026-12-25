using Aegis.Studio.Domain.Bookings;
using System.Security.Claims;
using System.Net.Mail;
using System.Text.Json;
using Aegis.Studio.Application.EmailRouting;
using Aegis.Studio.Web.Bookings;
using Aegis.Studio.Web.Persistence;
using Npgsql;

namespace Aegis.Studio.Web.Operations;

public sealed class StudioStore
{
    private readonly StudioDatabase database;
    private readonly WorkspaceStore workspaces;

    public StudioStore(StudioDatabase database, WorkspaceStore workspaces)
    {
        this.database = database;
        this.workspaces = workspaces;
    }

    public IReadOnlyList<StudioWorkspace> GetWorkspaces()
    {
        IReadOnlyList<StudioWorkspaceDefinition> definitions = workspaces.GetAll();
        using NpgsqlConnection connection = database.OpenConnection();
        List<StudioWorkspace> result = [];
        foreach (StudioWorkspaceDefinition workspace in definitions)
        {
            using NpgsqlCommand command = connection.CreateCommand();
            command.CommandText = "select count(*) from studio_conversations where workspace_id = $1 and not is_closed";
            command.Parameters.AddWithValue(workspace.Id);
            int openCount = Convert.ToInt32(command.ExecuteScalar());
            result.Add(new StudioWorkspace(workspace.Id, workspace.Name, workspace.EmailAddress ?? string.Empty, openCount));
        }
        return result;
    }

    public IReadOnlyList<StudioConversation> GetConversations(Guid? workspaceId)
    {
        using NpgsqlConnection connection = database.OpenConnection();
        using NpgsqlCommand command = connection.CreateCommand();
        command.CommandText = """
            select c.id, c.workspace_id, c.subject, c.contact_name, c.contact_address, c.channel,
                   c.is_closed, c.job_id, c.external_thread_id
            from studio_conversations c
            where not c.is_closed and ($1::uuid is null or c.workspace_id = $1)
            order by coalesce((select max(m.created_at_utc) from studio_messages m where m.conversation_id = c.id), c.created_at_utc) desc
            """;
        command.Parameters.AddWithValue((object?)workspaceId ?? DBNull.Value);
        using NpgsqlDataReader reader = command.ExecuteReader();
        List<StudioConversation> values = [];
        while (reader.Read())
        {
            values.Add(ReadConversation(reader));
        }
        return values;
    }

    public StudioConversation? GetConversation(Guid id)
    {
        using NpgsqlConnection connection = database.OpenConnection();
        using NpgsqlCommand command = connection.CreateCommand();
        command.CommandText = """
            select id, workspace_id, subject, contact_name, contact_address, channel, is_closed, job_id, external_thread_id
            from studio_conversations where id = $1
            """;
        command.Parameters.AddWithValue(id);
        using NpgsqlDataReader reader = command.ExecuteReader();
        return reader.Read() ? ReadConversation(reader) : null;
    }

    public StudioJob? GetJob(Guid id)
    {
        using NpgsqlConnection connection = database.OpenConnection();
        using NpgsqlCommand command = connection.CreateCommand();
        command.CommandText = "select id, workspace_id, conversation_id, title, client_name, status, event_date, created_at_utc, assigned_to, client_id, (select display_name from studio_clients where id=client_id),array(select workspace_id from studio_job_workspace_links where job_id=studio_jobs.id),job_lead,workflow_revision from studio_jobs where id = $1";
        command.Parameters.AddWithValue(id);
        using NpgsqlDataReader reader = command.ExecuteReader();
        return reader.Read() ? ReadJob(reader) : null;
    }

    public IReadOnlyList<StudioJob> GetJobs(Guid[]? allowedIds=null)
    {
        using NpgsqlConnection connection = database.OpenConnection();
        using NpgsqlCommand command = connection.CreateCommand();
        command.CommandText = "select id, workspace_id, conversation_id, title, client_name, status, event_date, created_at_utc, assigned_to, client_id, (select display_name from studio_clients where id=client_id),array(select workspace_id from studio_job_workspace_links where job_id=studio_jobs.id),job_lead,workflow_revision from studio_jobs where ($1::uuid[] is null or id=any($1)) order by created_at_utc desc";
        command.Parameters.AddWithValue((object?)allowedIds??DBNull.Value);
        using NpgsqlDataReader reader = command.ExecuteReader();
        List<StudioJob> values = [];
        while (reader.Read())
        {
            values.Add(ReadJob(reader,readFinancials:false));
        }
        reader.Close();
        var finances=new Dictionary<Guid,List<StudioFinancialEvent>>();var links=new Dictionary<Guid,List<Guid>>();
        using(var events=new NpgsqlCommand("select job_id,id,kind,amount,note,created_at_utc,payment_method,recorded_by from studio_financial_events where job_id=any($1) order by created_at_utc",connection))
        {
            events.Parameters.AddWithValue(values.Select(j=>j.Id).ToArray());using var rows=events.ExecuteReader();
            while(rows.Read()){Guid id=rows.GetGuid(0);if(!finances.TryGetValue(id,out var list))finances[id]=list=[];list.Add(new(rows.GetGuid(1),rows.GetString(2),rows.GetDecimal(3),rows.IsDBNull(4)?null:rows.GetString(4),rows.GetFieldValue<DateTimeOffset>(5),rows.IsDBNull(6)?null:rows.GetString(6),rows.IsDBNull(7)?null:rows.GetString(7)));}
        }
        using(var participation=new NpgsqlCommand("select job_id,workspace_id from studio_job_workspace_links where job_id=any($1)",connection))
        {
            participation.Parameters.AddWithValue(values.Select(j=>j.Id).ToArray());using var rows=participation.ExecuteReader();
            while(rows.Read()){Guid id=rows.GetGuid(0);if(!links.TryGetValue(id,out var list))links[id]=list=[];list.Add(rows.GetGuid(1));}
        }
        return values.Select(j=>j with{FinancialEvents=finances.GetValueOrDefault(j.Id,[]),ParticipatingWorkspaceIds=links.GetValueOrDefault(j.Id,[])}).ToArray();
    }

    public StudioConversation ReceiveInteraction(IncomingInteractionRequest request)
    {
        Guid workspaceId = ResolveWorkspace(request.WorkspaceId, request.Destination);
        Guid conversationId = Guid.NewGuid();
        DateTimeOffset now = DateTimeOffset.UtcNow;
        using NpgsqlConnection connection = database.OpenConnection();
        using NpgsqlTransaction transaction = connection.BeginTransaction();
        InsertConversation(connection, transaction, conversationId, workspaceId, request.Subject.Trim(), request.ContactName.Trim(), request.ContactAddress.Trim(), request.Source is null ? NormaliseChannel(request.Channel) : BookingSources.RequireSelectable(request.Source), null, now);
        InsertMessage(connection, transaction, new StudioMessage(Guid.NewGuid(), request.ContactName.Trim(), "External", request.Body.Trim(), now, null, null), conversationId);
        transaction.Commit();
        return GetConversation(conversationId)!;
    }

    public EmailIngestResult ReceiveEmail(InboundEmail email, EmailRouteResult route, Guid? associatedConversationId = null)
    {
        if (!route.IsRouted || !route.WorkspaceId.HasValue)
        {
            throw new InvalidOperationException("An email must be routed before it can be ingested.");
        }

        StudioConversation? duplicate = FindByExternalMessageId(email.MessageId)
            ?? (string.IsNullOrWhiteSpace(email.ProviderMessageId) ? null : FindByExternalMessageId(email.ProviderMessageId));
        if (duplicate is not null)
        {
            return new EmailIngestResult(duplicate, false, true);
        }

        StudioConversation? existing = associatedConversationId.HasValue ? GetConversation(associatedConversationId.Value) : null;
        StudioMessage message = new(Guid.NewGuid(), email.FromName.Trim(), "External", email.Body.Trim(), email.ReceivedAt.ToUniversalTime(), email.MessageId, email.FromAddress.Trim());
        if (existing is not null)
        {
            using NpgsqlConnection connection = database.OpenConnection();
            using NpgsqlTransaction transaction = connection.BeginTransaction();
            InsertMessage(connection, transaction, message, existing.Id, string.Join(", ", email.ToAddresses));
            transaction.Commit();
            return new EmailIngestResult(GetConversation(existing.Id)!, false, false);
        }

        Guid conversationId = Guid.NewGuid();
        using (NpgsqlConnection connection = database.OpenConnection())
        using (NpgsqlTransaction transaction = connection.BeginTransaction())
        {
            InsertConversation(connection, transaction, conversationId, route.WorkspaceId.Value, email.Subject.Trim(), email.FromName.Trim(), email.FromAddress.Trim(), "Email", NormaliseThreadId(email.ThreadId), email.ReceivedAt.ToUniversalTime());
            InsertMessage(connection, transaction, message, conversationId, string.Join(", ", email.ToAddresses));
            transaction.Commit();
        }
        return new EmailIngestResult(GetConversation(conversationId)!, true, false);
    }

    public StudioConversation AddMessage(Guid id, AddMessageRequest request, ClaimsPrincipal user)
        => AddMessage(id, request, user, Guid.NewGuid());

    public StudioConversation AddMessage(Guid id, AddMessageRequest request, ClaimsPrincipal user, Guid messageId)
    {
        StudioConversation conversation = GetConversation(id) ?? throw new KeyNotFoundException("Conversation was not found.");
        string userName = user.FindFirstValue("login_name") ?? user.FindFirstValue(ClaimTypes.NameIdentifier) ?? user.Identity?.Name ?? "unknown";
        string displayName = user.Identity?.Name ?? userName;
        StudioMessage message = new(messageId, displayName, request.IsInternal ? "Internal" : "External", request.Body.Trim(), DateTimeOffset.UtcNow, null, userName);
        using NpgsqlConnection connection = database.OpenConnection();
        using NpgsqlTransaction transaction = connection.BeginTransaction();
        using NpgsqlCommand command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = "insert into studio_messages(id, conversation_id, author_user_name, author_display_name, visibility, body, created_at_utc, external_message_id) values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict (id) do nothing";
        command.Parameters.AddWithValue(message.Id);
        command.Parameters.AddWithValue(conversation.Id);
        command.Parameters.AddWithValue((object?)message.AuthorUserName ?? DBNull.Value);
        command.Parameters.AddWithValue(message.Author);
        command.Parameters.AddWithValue(message.Visibility);
        command.Parameters.AddWithValue(message.Body);
        command.Parameters.AddWithValue(message.CreatedAt);
        command.Parameters.AddWithValue(DBNull.Value);
        command.ExecuteNonQuery();
        transaction.Commit();
        return GetConversation(id)!;
    }

    public StudioJob CreateJob(Guid conversationId, CreateJobRequest request)
    {
        StudioConversation conversation = GetConversation(conversationId) ?? throw new KeyNotFoundException("Conversation was not found.");
        if (conversation.JobId.HasValue)
        {
            StudioJob? existing = GetJob(conversation.JobId.Value);
            if (existing is not null)
            {
                return existing;
            }
        }

        Guid id = Guid.NewGuid();
        using NpgsqlConnection connection = database.OpenConnection();
        using NpgsqlTransaction transaction = connection.BeginTransaction();
        using (var locked = new NpgsqlCommand("select job_id from studio_conversations where id=$1 for update",connection,transaction))
        {
            locked.Parameters.AddWithValue(conversationId);
            if(locked.ExecuteScalar() is Guid linked) { transaction.Commit(); return GetJob(linked)!; }
        }
        using (NpgsqlCommand command = connection.CreateCommand())
        {
            command.Transaction = transaction;
            command.CommandText = """
                insert into studio_jobs(id, workspace_id, conversation_id, title, client_name, status, event_date, created_at_utc, assigned_to, job_lead, client_id)
                values ($1,$2,$3,$4,coalesce((select cl.display_name from studio_clients cl join studio_conversations cv on cv.client_id=cl.id where cv.id=$3),$5),'Pending',$6,$7,null,null,(select client_id from studio_conversations where id=$3))
                """;
            command.Parameters.AddWithValue(id);
            command.Parameters.AddWithValue(conversation.WorkspaceId);
            command.Parameters.AddWithValue(conversation.Id);
            command.Parameters.AddWithValue(request.Title.Trim());
            command.Parameters.AddWithValue(conversation.ContactName);
            command.Parameters.AddWithValue((object?)request.EventDate ?? DBNull.Value);
            command.Parameters.AddWithValue(DateTimeOffset.UtcNow);
            command.ExecuteNonQuery();
        }
        using (NpgsqlCommand command = connection.CreateCommand())
        {
            command.Transaction = transaction;
            command.CommandText = "update studio_conversations set job_id = $1 where id = $2";
            command.Parameters.AddWithValue(id);
            command.Parameters.AddWithValue(conversation.Id);
            command.ExecuteNonQuery();
        }
        transaction.Commit();
        return GetJob(id)!;
    }

    public StudioJob CreateBookingJob(CreateBookingIntakeRequest request)
    {
        Guid workspaceId = ResolveWorkspace(request.WorkspaceId, request.Destination);
        string address = !string.IsNullOrWhiteSpace(request.ClientEmail) ? request.ClientEmail.Trim() : request.ClientPhone?.Trim() ?? "Walk-in";
        string note = string.IsNullOrWhiteSpace(request.Notes) ? $"Booking request for {request.SessionType}." : request.Notes.Trim();
        StudioConversation conversation = ReceiveInteraction(new IncomingInteractionRequest(workspaceId, null, request.ClientName, address, $"{request.SessionType} booking", note, request.Source));
        return CreateJob(conversation.Id, new CreateJobRequest(request.SessionType, DateOnly.FromDateTime(request.StartsAt.UtcDateTime)));
    }

    public StudioJob UpdateJob(Guid id, UpdateJobRequest request)
    {
        StudioJob current = GetJob(id) ?? throw new KeyNotFoundException("Job was not found.");
        if(!string.IsNullOrWhiteSpace(request.Status)&&request.Status.Trim()!=current.Status || !string.IsNullOrWhiteSpace(request.AssignedTo)&&request.AssignedTo.Trim()!=current.AssignedTo)
            throw new ArgumentException("Use the versioned Job workflow actions for status and owner changes.");
        if(request.ExpectedRevision is null)throw new ArgumentException("The current Job revision is required.");
        using var connection=database.OpenConnection();using var command=connection.CreateCommand();
        command.CommandText="update studio_jobs set event_date=$2 where id=$1 and workflow_revision=$3";
        command.Parameters.AddWithValue(id);command.Parameters.AddWithValue((object?)(request.EventDate??current.EventDate)??DBNull.Value);command.Parameters.AddWithValue(request.ExpectedRevision.Value);
        if(command.ExecuteNonQuery()!=1)throw new Aegis.Studio.Web.Workflow.WorkflowConflictException();
        return GetJob(id)!;
    }

    public StudioJob MoveJobWorkspace(Guid id, Guid workspaceId)
    {
        StudioJob current=GetJob(id)??throw new KeyNotFoundException("Job was not found.");
        if(current.WorkspaceId==workspaceId)return current;
        using NpgsqlConnection connection=database.OpenConnection();
        using NpgsqlTransaction transaction=connection.BeginTransaction();
        using(NpgsqlCommand job=connection.CreateCommand())
        {
            job.Transaction=transaction;
            job.CommandText="update studio_jobs set workspace_id=$2 where id=$1";
            job.Parameters.AddWithValue(id);job.Parameters.AddWithValue(workspaceId);
            if(job.ExecuteNonQuery()!=1)throw new KeyNotFoundException("Job was not found.");
        }
        using(NpgsqlCommand conversation=connection.CreateCommand())
        {
            conversation.Transaction=transaction;
            conversation.CommandText="update studio_conversations set workspace_id=$2 where id=$1";
            conversation.Parameters.AddWithValue(current.ConversationId);conversation.Parameters.AddWithValue(workspaceId);
            conversation.ExecuteNonQuery();
        }
        transaction.Commit();
        return GetJob(id)!;
    }

    public StudioJob AddFinancialEvent(Guid id, AddFinancialEventRequest request,string? actor=null,Guid? eventId=null)
    {
        if (GetJob(id) is null)
        {
            throw new KeyNotFoundException("Job was not found.");
        }
        using NpgsqlConnection connection = database.OpenConnection();
        using NpgsqlCommand command = connection.CreateCommand();
        command.CommandText = "insert into studio_financial_events(id, job_id, kind, amount, note, created_at_utc,payment_method,recorded_by) values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict(id) do nothing";
        command.Parameters.AddWithValue(eventId??Guid.NewGuid());
        command.Parameters.AddWithValue(id);
        command.Parameters.AddWithValue(request.Kind.Trim());
        command.Parameters.AddWithValue(request.Amount);
        command.Parameters.AddWithValue((object?)request.Note?.Trim() ?? DBNull.Value);
        command.Parameters.AddWithValue(DateTimeOffset.UtcNow);
        command.Parameters.AddWithValue((object?)request.PaymentMethod??DBNull.Value);
        command.Parameters.AddWithValue((object?)actor??DBNull.Value);
        command.ExecuteNonQuery();
        return GetJob(id)!;
    }

    public AccountsSummary GetAccountsSummary()
    {
        using NpgsqlConnection connection = database.OpenConnection();
        using NpgsqlCommand command = connection.CreateCommand();
        command.CommandText = """
            select coalesce((select sum(amount) from studio_financial_events),0),
                   (select count(distinct job_id) from studio_financial_events),
                   (select count(*) from studio_jobs)
            """;
        using NpgsqlDataReader reader = command.ExecuteReader();
        reader.Read();
        return new AccountsSummary(reader.GetDecimal(0), reader.GetInt32(1), reader.GetInt32(2));
    }

    private Guid ResolveWorkspace(Guid? id, string? destination)
    {
        if (id.HasValue)
        {
            StudioWorkspaceDefinition? workspace = workspaces.Get(id.Value);
            if (workspace is null || !workspace.IsEnabled)
            {
                throw new InvalidOperationException("The selected workspace does not exist or is disabled.");
            }
            return workspace.Id;
        }

        if (string.IsNullOrWhiteSpace(destination))
        {
            throw new InvalidOperationException("WorkspaceId or an exact workspace route/address is required.");
        }

        StudioWorkspaceDefinition? byRoute = workspaces.FindByRouteKey(destination);
        StudioWorkspaceDefinition? byAddress = workspaces.FindByAddress(destination);
        StudioWorkspaceDefinition? resolved = byRoute ?? byAddress;
        return resolved?.Id ?? throw new InvalidOperationException("No workspace matches the supplied route/address. Heuristic routing is disabled.");
    }

    private StudioConversation? FindByExternalMessageId(string messageId)
    {
        using NpgsqlConnection connection = database.OpenConnection();
        using NpgsqlCommand command = connection.CreateCommand();
        command.CommandText = "select conversation_id from studio_messages where external_message_id = $1 limit 1";
        command.Parameters.AddWithValue(messageId);
        object? value = command.ExecuteScalar();
        return value is Guid id ? GetConversation(id) : null;
    }

    private StudioConversation ReadConversation(NpgsqlDataReader reader)
    {
        Guid id = reader.GetGuid(0);
        List<StudioMessage> messages = GetMessages(id);
        return new StudioConversation(id, reader.GetGuid(1), reader.GetString(2), reader.GetString(3), reader.GetString(4), reader.GetString(5), reader.GetBoolean(6), reader.IsDBNull(7) ? null : reader.GetGuid(7), messages, reader.IsDBNull(8) ? null : reader.GetString(8));
    }

    internal IReadOnlyList<Guid> GetJobConversationIds(Guid jobId)
    {
        using var connection = database.OpenConnection();
        using var command = new NpgsqlCommand("""
            select conversation_id from studio_jobs where id=$1
            union
            select id from studio_conversations where job_id=$1
            """, connection);
        command.Parameters.AddWithValue(jobId);
        using var reader = command.ExecuteReader();
        List<Guid> ids = [];
        while (reader.Read()) ids.Add(reader.GetGuid(0));
        return ids;
    }

    internal StudioConversation WithMessagePresentation(StudioConversation conversation)
    {
        using var connection = database.OpenConnection();
        using var command = new NpgsqlCommand("""
            select m.id,o.delivery_channel,s.classification is not null,e.headers::text
            from studio_messages m
            left join studio_outbound_email o on o.id=m.id and o.conversation_id=m.conversation_id
            left join studio_system_message_classifications s on s.conversation_message_id=m.id
            left join studio_inbound_email_messages e on e.id=m.id and e.kind='Conversation'
            where m.conversation_id=$1 and (o.id is not null or s.classification is not null or e.id is not null)
            """, connection);
        command.Parameters.AddWithValue(conversation.Id);
        using var reader = command.ExecuteReader();
        var metadata = new Dictionary<Guid, (string? Channel, bool System, Dictionary<string, string>? Headers)>();
        while (reader.Read())
            metadata[reader.GetGuid(0)] = (reader.IsDBNull(1) ? null : reader.GetString(1), reader.GetBoolean(2),
                reader.IsDBNull(3) ? null : JsonSerializer.Deserialize<Dictionary<string, string>>(reader.GetString(3)));
        return conversation with
        {
            Messages = conversation.Messages.Select(message => metadata.TryGetValue(message.Id, out var data)
                ? message with { Channel = data.Channel, IsSystemMessage = data.System, OriginalHeaders = data.Headers }
                : message).ToList()
        };
    }

    private List<StudioMessage> GetMessages(Guid conversationId)
    {
        using NpgsqlConnection connection = database.OpenConnection();
        using NpgsqlCommand command = connection.CreateCommand();
        command.CommandText = "select id, author_display_name, visibility, body, created_at_utc, external_message_id, author_user_name, recipient_header from studio_messages where conversation_id=$1 order by created_at_utc,id";
        command.Parameters.AddWithValue(conversationId);
        using NpgsqlDataReader reader = command.ExecuteReader();
        List<StudioMessage> values = [];
        while (reader.Read())
        {
            values.Add(new StudioMessage(reader.GetGuid(0), reader.GetString(1), reader.GetString(2), reader.GetString(3),
                reader.GetFieldValue<DateTimeOffset>(4), reader.IsDBNull(5) ? null : reader.GetString(5),
                reader.IsDBNull(6) ? null : reader.GetString(6), ReadRecipientAddresses(reader.IsDBNull(7) ? null : reader.GetString(7))));
        }
        return values;
    }

    private static string[] ReadRecipientAddresses(string? header)
    {
        if (string.IsNullOrWhiteSpace(header)) return [];
        try
        {
            var addresses = new MailAddressCollection();
            addresses.Add(header);
            return addresses.Select(address => address.Address).Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
        }
        catch (FormatException) { return []; }
    }

    private StudioJob ReadJob(NpgsqlDataReader reader,bool readFinancials=true)
    {
        Guid id = reader.GetGuid(0);
        return new StudioJob(id, reader.GetGuid(1), reader.GetGuid(2), reader.GetString(3), reader.GetString(4), reader.GetString(5), reader.IsDBNull(6) ? null : DateOnly.FromDateTime(reader.GetDateTime(6)), reader.GetFieldValue<DateTimeOffset>(7), reader.IsDBNull(8) ? null : reader.GetString(8), readFinancials?GetFinancialEvents(id):[], reader.IsDBNull(9)?null:reader.GetGuid(9), reader.IsDBNull(10)?null:reader.GetString(10),reader.FieldCount>11?reader.GetFieldValue<Guid[]>(11):null, reader.FieldCount>12 && !reader.IsDBNull(12) ? reader.GetString(12) : null,reader.GetInt64(13));
    }

    private List<StudioFinancialEvent> GetFinancialEvents(Guid jobId)
    {
        using NpgsqlConnection connection = database.OpenConnection();
        using NpgsqlCommand command = connection.CreateCommand();
        command.CommandText = "select id, kind, amount, note, created_at_utc,payment_method,recorded_by from studio_financial_events where job_id=$1 order by created_at_utc";
        command.Parameters.AddWithValue(jobId);
        using NpgsqlDataReader reader = command.ExecuteReader();
        List<StudioFinancialEvent> values = [];
        while (reader.Read())
        {
            values.Add(new StudioFinancialEvent(reader.GetGuid(0), reader.GetString(1), reader.GetDecimal(2), reader.IsDBNull(3) ? null : reader.GetString(3), reader.GetFieldValue<DateTimeOffset>(4),reader.IsDBNull(5)?null:reader.GetString(5),reader.IsDBNull(6)?null:reader.GetString(6)));
        }
        return values;
    }

    private static void InsertConversation(NpgsqlConnection connection, NpgsqlTransaction transaction, Guid id, Guid workspaceId, string subject, string contactName, string contactAddress, string channel, string? externalThreadId, DateTimeOffset createdAt)
    {
        using NpgsqlCommand command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = "insert into studio_conversations(id, workspace_id, subject, contact_name, contact_address, channel, is_closed, job_id, external_thread_id, created_at_utc) values ($1,$2,$3,$4,$5,$6,false,null,$7,$8)";
        command.Parameters.AddWithValue(id);
        command.Parameters.AddWithValue(workspaceId);
        command.Parameters.AddWithValue(subject);
        command.Parameters.AddWithValue(contactName);
        command.Parameters.AddWithValue(contactAddress);
        command.Parameters.AddWithValue(channel);
        command.Parameters.AddWithValue((object?)externalThreadId ?? DBNull.Value);
        command.Parameters.AddWithValue(createdAt);
        command.ExecuteNonQuery();
    }

    private static void InsertMessage(NpgsqlConnection connection, NpgsqlTransaction transaction, StudioMessage message, Guid conversationId, string? recipientHeader = null)
    {
        using NpgsqlCommand command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = "insert into studio_messages(id, conversation_id, author_user_name, author_display_name, visibility, body, created_at_utc, external_message_id, recipient_header) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)";
        command.Parameters.AddWithValue(message.Id);
        command.Parameters.AddWithValue(conversationId);
        command.Parameters.AddWithValue((object?)message.AuthorUserName ?? DBNull.Value);
        command.Parameters.AddWithValue(message.Author);
        command.Parameters.AddWithValue(message.Visibility);
        command.Parameters.AddWithValue(message.Body);
        command.Parameters.AddWithValue(message.CreatedAt);
        command.Parameters.AddWithValue((object?)message.ExternalMessageId ?? DBNull.Value);
        command.Parameters.AddWithValue((object?)recipientHeader ?? DBNull.Value);
        command.ExecuteNonQuery();
    }

    private static string NormaliseChannel(string? channel) => string.IsNullOrWhiteSpace(channel) ? "Staff Entry" : channel.Trim();
    private static string? NormaliseThreadId(string? id) => string.IsNullOrWhiteSpace(id) ? null : id.Trim();
}

public sealed record StudioWorkspace(Guid Id, string Name, string Address, int OpenCount);
public sealed record StudioConversation(Guid Id, Guid WorkspaceId, string Subject, string ContactName, string ContactAddress, string Channel, bool IsClosed, Guid? JobId, List<StudioMessage> Messages, string? ExternalThreadId = null);
public sealed record StudioMessage(Guid Id, string Author, string Visibility, string Body, DateTimeOffset CreatedAt,
    string? ExternalMessageId = null, string? AuthorUserName = null, string[]? RecipientAddresses = null,
    string? Channel = null, bool IsSystemMessage = false, Dictionary<string, string>? OriginalHeaders = null)
{
    public string Direction => Channel is not null || (ExternalMessageId is null && AuthorUserName is not null)
        ? "Outgoing" : "Incoming";
    public bool IsWorkflowEvent => Visibility == "Internal" && ExternalMessageId is { } key &&
        (key.StartsWith("gallery-selection:", StringComparison.Ordinal) || key.StartsWith("gallery-publication:", StringComparison.Ordinal));
}
public sealed record StudioJob(Guid Id, Guid WorkspaceId, Guid ConversationId, string Title, string ClientName, string Status, DateOnly? EventDate, DateTimeOffset CreatedAt, string? AssignedTo = null, List<StudioFinancialEvent>? FinancialEvents = null, Guid? ClientId = null, string? LinkedClientName = null,IReadOnlyList<Guid>? ParticipatingWorkspaceIds=null,string? JobLead=null,long WorkflowRevision=0);
public sealed record StudioFinancialEvent(Guid Id, string Kind, decimal Amount, string? Note, DateTimeOffset CreatedAt,string? PaymentMethod=null,string? RecordedBy=null);
public sealed record EmailIngestResult(StudioConversation Conversation, bool CreatedConversation, bool WasDuplicate);
public sealed record IncomingInteractionRequest(Guid? WorkspaceId, string? Destination, string ContactName, string ContactAddress, string Subject, string Body, string? Channel,string? Source=null);
public sealed record AddMessageRequest(string Body, bool IsInternal, string? SendingIdentity = null,
    Guid? RequestId = null, string? WhatsAppTemplate = null, string? WhatsAppTemplateLanguage = null,
    string[]? WhatsAppTemplateParameters = null, Guid? ReplyToMessageId = null,
    Guid? WhatsAppAttachmentId = null, bool WhatsAppVoice = false);
public sealed record CreateJobRequest(string Title, DateOnly? EventDate);
public sealed record UpdateJobRequest(string? Status, string? AssignedTo, DateOnly? EventDate,long? ExpectedRevision=null);
public sealed record PipelineJobTransitionRequest(string? Status, Guid? WorkspaceId, string? Reason,long ExpectedRevision=0,Guid OperationId=default);
public sealed record AddFinancialEventRequest(string Kind, decimal Amount, string? Note,string? PaymentMethod=null);
public sealed record AccountsSummary(decimal RecordedAmount, int JobsWithFinancialActivity, int TotalJobs);


