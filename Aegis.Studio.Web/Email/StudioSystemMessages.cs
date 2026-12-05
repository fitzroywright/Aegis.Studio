using System.Security.Claims;
using System.Text.Json;
using System.Text.Json.Serialization;
using Aegis.Studio.Application.EmailRouting;
using Aegis.Studio.Web.Messaging;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Storage;
using Npgsql;
using static Aegis.Studio.Web.Messaging.StudioUnifiedMessaging;

namespace Aegis.Studio.Web.Email;

public sealed record StudioSystemMessage(Guid Id, Guid ThreadId, string Kind, Guid? WorkspaceId, string Subject,
    DateTimeOffset ReceivedAtUtc, SystemMessageClassification Classification, string? AssignedTo, DateTimeOffset? ResolvedAtUtc, bool CanManage = false);
public sealed record SystemMessageEdit(SystemMessageSubtype? Subtype, string? AssignedTo, bool Resolved);
public sealed record SystemMessageAssignee(string UserName, string DisplayName);

public sealed class StudioSystemMessages(StudioDatabase database, WorkspaceAccessService workspaces, JobAccessService jobs,
    StudioInquiryAssociations associations, StudioInAppMessageStore threads)
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    {
        Converters = { new JsonStringEnumConverter(allowIntegerValues: false) }
    };

    internal static void SaveAutomatic(NpgsqlConnection c, NpgsqlTransaction? tx, Guid id, bool legacy, SystemMessageClassification classification)
    {
        using var q = new NpgsqlCommand("""
            insert into studio_system_message_classifications(message_id,conversation_message_id,inapp_message_id,classification)
            values($1,$2,$3,$4::jsonb) on conflict(message_id) do nothing
            """, c, tx);
        Add(q, id, legacy ? id : null, legacy ? null : id, JsonSerializer.Serialize(classification, Json));
        q.ExecuteNonQuery();
    }

    public IReadOnlyList<StudioSystemMessage> List(ClaimsPrincipal user)
    {
        var scopes = workspaces.GetAccessibleWorkspaceIds(user).Where(id => workspaces.HasPermission(user,id,"View")).ToArray();
        var replyScopes = scopes.Where(id => workspaces.HasPermission(user,id,"ReplyRequester")).ToArray();
        var access = jobs.GetPermissionMap(user);
        Guid[] legacyJobs = access.Where(p => p.Value.ViewConversation).Select(p => p.Key).ToArray();
        Guid[] threadJobs = access.Where(p => p.Value.ViewJob).Select(p => p.Key).ToArray();
        using var c = database.OpenConnection();
        using var q = new NpgsqlCommand("""
            select e.id,e.thread_id,e.kind,e.workspace_id,e.job_id,e.subject,e.received,
                   s.classification::text,s.assigned_to,s.resolved_at_utc
            from studio_system_message_classifications s join studio_inbound_email_messages e on e.id=s.message_id
             where s.classification is not null and (
                (e.job_id is null and e.workspace_id=any($1))
                or (e.kind='Conversation' and e.job_id=any($2))
                or (e.kind='Thread' and e.job_id=any($3))
                or (e.is_direct and exists(select 1 from studio_message_thread_members m
                    where m.thread_id=e.thread_id and lower(m.user_name)=lower($4))))
            """, c);
        Add(q, scopes, legacyJobs, threadJobs, CurrentUser(user));
        using var reader = q.ExecuteReader();
        List<StudioSystemMessage> values = [];
        while (reader.Read())
        {
            Guid? workspace = reader.IsDBNull(3) ? null : reader.GetGuid(3);
            bool canManage = !reader.IsDBNull(4)
                ? access.TryGetValue(reader.GetGuid(4),out var permissions) && permissions.EditJob && permissions.ReplyRequester
                : workspace is not Guid workspaceId || replyScopes.Contains(workspaceId);
            var classification = JsonSerializer.Deserialize<SystemMessageClassification>(reader.GetString(7),Json)!;
            values.Add(Summary(reader.GetGuid(0),reader.GetGuid(1),reader.GetString(2),workspace,reader.GetString(5),
                reader.GetFieldValue<DateTimeOffset>(6),classification,reader.IsDBNull(8) ? null : reader.GetString(8),
                reader.IsDBNull(9) ? null : reader.GetFieldValue<DateTimeOffset>(9)) with { CanManage = canManage });
        }
        return values;
    }

    public object GetSettings(Guid id, ClaimsPrincipal user)
    {
        var entry = Get(id);
        AssertView(entry, user);
        bool canManage = CanManage(entry, user);
        return new { canManage, message = entry.Summary, assignees = canManage ? Assignees(entry) : [],
            subtypes = Enum.GetNames<SystemMessageSubtype>() };
    }

    internal void AssertSystemMessageView(Guid id, ClaimsPrincipal user)
    {
        var entry = Get(id);
        AssertView(entry, user);
        if (entry.Summary is null) throw new KeyNotFoundException();
    }

    public object ReadOriginal(Guid id, ClaimsPrincipal user, AttachmentStore legacyFiles, StudioMessageAttachmentStore threadFiles)
    {
        var entry = Get(id);
        AssertView(entry, user);
        if (entry.Summary is null) throw new KeyNotFoundException();
        var files = CanViewAttachments(entry, user)
            ? entry.IsLegacy
                ? LegacyAttachments(entry, legacyFiles)
                : threadFiles.GetForThread(entry.ThreadId).Where(f => f.MessageId == id)
                    .Select(f => new { f.FileName, Url = $"/api/message-attachments/{f.Id}" }).ToArray()
            : [];
        return new { entry.Summary, message = new StudioInAppMessage(id, entry.ThreadId, entry.Email.FromAddress,
            entry.Email.Body, entry.Email.ReceivedAt, entry.Email.Subject, InternetMessageId: entry.Email.MessageId),
            headers = entry.Email.InternetHeaders, files, canManage = CanManage(entry,user) };
    }

    public void Edit(Guid id, SystemMessageEdit edit, ClaimsPrincipal user)
    {
        var entry = Get(id);
        AssertView(entry, user);
        if (!CanManage(entry, user)) throw new UnauthorizedAccessException();
        if (edit.Subtype is { } subtype && !Enum.IsDefined(subtype))
            throw new InvalidOperationException("Choose a valid classification.");
        var classification = edit.Subtype.HasValue
            ? edit.Subtype == entry.Summary?.Classification.Subtype ? entry.Summary.Classification : SystemMessageClassifier.Classify(entry.Email, edit.Subtype)
            : null;
        string? assignee = string.IsNullOrWhiteSpace(edit.AssignedTo) ? null : edit.AssignedTo.Trim();
        if (assignee is not null && (classification?.Actionable != true ||
            !Assignees(entry).Any(a => a.UserName.Equals(assignee,StringComparison.OrdinalIgnoreCase))))
            throw new InvalidOperationException("Choose a staff member with access to this actionable message.");
        using var c = database.OpenConnection();
        using var q = new NpgsqlCommand("""
            insert into studio_system_message_classifications(message_id,conversation_message_id,inapp_message_id,
                classification,corrected_by,assigned_to,resolved_at_utc,resolved_by)
            values($1,$2,$3,$4::jsonb,$5,$6,case when $7 then now() end,case when $7 then $5 end)
            on conflict(message_id) do update set classification=excluded.classification,corrected_by=excluded.corrected_by,
                assigned_to=excluded.assigned_to,resolved_at_utc=case when $7 then
                    coalesce(studio_system_message_classifications.resolved_at_utc,excluded.resolved_at_utc) end,
                resolved_by=case when $7 then coalesce(studio_system_message_classifications.resolved_by,excluded.resolved_by) end
            """, c);
        Add(q, id, entry.IsLegacy ? id : null, entry.IsLegacy ? null : id,
            classification is null ? null : JsonSerializer.Serialize(classification, Json),
            CurrentUser(user), assignee, classification is not null && edit.Resolved);
        q.ExecuteNonQuery();
    }

    public int Backfill(CancellationToken token)
    {
        using var c = database.OpenConnection();
        Guid cursor = Guid.Empty;
        int classified = 0;
        while (true)
        {
            token.ThrowIfCancellationRequested();
            using var q = new NpgsqlCommand(Select + " where e.id>$1 and s.message_id is null order by e.id limit 250", c);
            Add(q, cursor);
            List<Entry> batch = [];
            using (var reader = q.ExecuteReader())
                while (reader.Read()) batch.Add(Read(reader));
            if (batch.Count == 0) return classified;
            using var tx = c.BeginTransaction();
            foreach (var entry in batch)
            {
                token.ThrowIfCancellationRequested();
                if (SystemMessageClassifier.Classify(entry.Email) is { } classification)
                {
                    SaveAutomatic(c, tx, entry.Id, entry.IsLegacy, classification);
                    classified++;
                }
            }
            tx.Commit();
            cursor = batch[^1].Id;
        }
    }

    private Entry Get(Guid id)
    {
        using var c = database.OpenConnection();
        using var q = new NpgsqlCommand(Select + " where e.id=$1", c);
        Add(q, id);
        using var reader = q.ExecuteReader();
        return reader.Read() ? Read(reader) : throw new KeyNotFoundException();
    }

    private void AssertView(Entry entry, ClaimsPrincipal user)
    {
        if (!CanView(entry, user)) throw new UnauthorizedAccessException();
    }

    private bool CanView(Entry entry, ClaimsPrincipal user)
    {
        if (entry.IsLegacy) return associations.CanAccess(entry.ThreadId, user);
        try { threads.AssertThreadAccess(entry.ThreadId, user); return true; }
        catch (UnauthorizedAccessException) { return false; }
    }

    private bool CanManage(Entry entry, ClaimsPrincipal user) => entry.IsLegacy
        ? associations.CanAccess(entry.ThreadId, user, true)
        : associations.CanReviewThread(entry.ThreadId, user);

    public bool CanViewThreadSystemAttachments(Guid threadId, ClaimsPrincipal user)
    {
        using var c = database.OpenConnection();
        using var q = new NpgsqlCommand("select scope_type,scope_id from studio_message_threads where id=$1",c);
        Add(q,threadId);
        using var reader = q.ExecuteReader();
        if (!reader.Read()) return false;
        string scope = reader.GetString(0);
        Guid? scopeId = reader.IsDBNull(1) ? null : reader.GetGuid(1);
        reader.Close();
        return scope switch
        {
            "Direct" => true,
            "Job" when scopeId.HasValue => jobs.HasPermission(user,scopeId.Value,"ViewAttachments"),
            "Workspace" when scopeId.HasValue => workspaces.HasPermission(user,scopeId.Value,"ViewAttachments"),
            _ => false
        };
    }

    public void AssertThreadAttachmentAccess(Guid messageId, Guid threadId, ClaimsPrincipal user)
    {
        using var c = database.OpenConnection();
        using var q = new NpgsqlCommand("select exists(select 1 from studio_system_message_classifications where inapp_message_id=$1 and classification is not null)",c);
        Add(q,messageId);
        if ((bool)q.ExecuteScalar()! && !CanViewThreadSystemAttachments(threadId,user))
            throw new UnauthorizedAccessException();
    }

    private bool CanViewAttachments(Entry entry, ClaimsPrincipal user) => entry.JobId is Guid job
        ? jobs.HasPermission(user, job, "ViewAttachments")
        : entry.WorkspaceId is not Guid workspace || workspaces.HasPermission(user, workspace, "ViewAttachments");

    private SystemMessageAssignee[] Assignees(Entry entry)
    {
        using var c = database.OpenConnection();
        using var q = new NpgsqlCommand("""
            select distinct on (lower(user_name)) user_name, display_name from (
              select user_name,display_name from studio_workspace_members where workspace_id=$1 and is_active
              union all
              select user_name,user_name from studio_message_thread_members where thread_id=$2
              union all
              select user_name,display_name from studio_job_members where job_id=$3 and is_active
            ) staff order by lower(user_name),display_name
            """, c);
        Guid? workspace = entry.WorkspaceId;
        if (workspace is null && entry.JobId is Guid job)
        {
            using var find = new NpgsqlCommand("select workspace_id from studio_jobs where id=$1", c);
            Add(find, job);
            workspace = find.ExecuteScalar() as Guid?;
        }
        Add(q, workspace, entry.ThreadId, entry.JobId);
        List<SystemMessageAssignee> candidates = [];
        using (var reader = q.ExecuteReader())
            while (reader.Read()) candidates.Add(new(reader.GetString(0),reader.GetString(1)));
        return candidates.Where(candidate => CanView(entry, new ClaimsPrincipal(new ClaimsIdentity(
                [new Claim("login_name",candidate.UserName)],"System message assignment"))))
            .OrderBy(candidate => candidate.DisplayName).ToArray();
    }

    private object[] LegacyAttachments(Entry entry, AttachmentStore store)
    {
        using var c = database.OpenConnection();
        using var q = new NpgsqlCommand("""
            select array(select attachment_id from studio_email_attachment_links where message_id=$1),
                   not exists(select 1 from studio_inbound_email_messages where thread_id=$2 and id<>$1)
            """, c);
        Add(q, entry.Id, entry.ThreadId);
        using var reader = q.ExecuteReader();
        reader.Read();
        var linked = reader.GetFieldValue<Guid[]>(0).ToHashSet();
        bool soleEmail = reader.GetBoolean(1);
        return store.GetForConversation(entry.ThreadId).Where(f => linked.Contains(f.Id) ||
                (soleEmail && f.Visibility=="External" && string.Equals(f.UploadedBy,entry.Email.FromAddress,StringComparison.OrdinalIgnoreCase)))
            .Select(f => new { f.FileName, Url = $"/api/attachments/{f.Id}" }).ToArray();
    }

    private static Entry Read(NpgsqlDataReader r)
    {
        Guid id = r.GetGuid(0), thread = r.GetGuid(1);
        string kind = r.GetString(2), subject = r.GetString(6);
        Guid? workspace = r.IsDBNull(3) ? null : r.GetGuid(3);
        Guid? job = r.IsDBNull(4) ? null : r.GetGuid(4);
        var received = r.GetFieldValue<DateTimeOffset>(8);
        var headers = JsonSerializer.Deserialize<Dictionary<string,string>>(r.GetString(9)) ?? [];
        var email = new InboundEmail(r.GetString(10),null,r.GetString(5),r.GetString(5),[],[],headers,subject,r.GetString(7),received);
        var classification = r.IsDBNull(11) ? null : JsonSerializer.Deserialize<SystemMessageClassification>(r.GetString(11),Json);
        StudioSystemMessage? summary = classification is null ? null : Summary(id,thread,kind,workspace,subject,
            received,classification,r.IsDBNull(12) ? null : r.GetString(12),r.IsDBNull(13) ? null : r.GetFieldValue<DateTimeOffset>(13));
        return new(id,thread,kind == "Conversation",workspace,job,email,summary);
    }

    private static StudioSystemMessage Summary(Guid id, Guid thread, string kind, Guid? workspace, string subject,
        DateTimeOffset received, SystemMessageClassification classification, string? assignedTo, DateTimeOffset? resolved) =>
        new(id,thread,kind,workspace,classification.Subtype == SystemMessageSubtype.Verification ? "Verification message" : subject,
            received,classification,assignedTo,resolved);

    private sealed record Entry(Guid Id, Guid ThreadId, bool IsLegacy, Guid? WorkspaceId, Guid? JobId, InboundEmail Email, StudioSystemMessage? Summary);

    private const string Select = """
        select e.id,e.thread_id,e.kind,e.workspace_id,e.job_id,e.sender,e.subject,e.body,e.received,e.headers::text,
               e.internet_id,s.classification::text,s.assigned_to,s.resolved_at_utc
        from studio_inbound_email_messages e left join studio_system_message_classifications s on s.message_id=e.id
        """;
}

public sealed class SystemMessageBackfillWorker(StudioSystemMessages messages, ILogger<SystemMessageBackfillWorker> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                messages.Backfill(stoppingToken);
                return;
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { return; }
            catch (Exception error)
            {
                logger.LogError(error,"Historical email classification failed. Retrying in one minute.");
                await Task.Delay(TimeSpan.FromMinutes(1), stoppingToken);
            }
        }
    }
}
