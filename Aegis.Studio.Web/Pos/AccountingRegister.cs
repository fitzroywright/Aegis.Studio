using System.Text.Json;
using Aegis.Pos.Core;
using Aegis.Studio.Web.Calendars;
using Npgsql;
using static Aegis.Studio.Web.Production.CommercialTemplateStore;

namespace Aegis.Studio.Web.Pos;

public sealed partial class AccountingStore
{
    private const string SessionColumns = "id,terminal_id,cashier_user_id,opening_float,opened_at_utc,closed_at_utc,counted_cash,expected_cash,variance,status";

    private static void EnsureRegisterSchema(NpgsqlConnection connection)
    {
        using var tx = connection.BeginTransaction();
        LockRegister(connection, tx);
        Execute(connection, tx, """
            create table if not exists studio_register_migrations(name text primary key);
            alter table studio_register_sessions add column if not exists reconciliation jsonb;
            alter table studio_register_sessions add column if not exists count_by text;
            alter table studio_register_sessions add column if not exists variance_approved_by text;
            alter table studio_register_sessions add column if not exists variance_approved_at timestamptz;
            alter table studio_register_sessions add column if not exists variance_note text;
            create table if not exists studio_register_terminals(
                terminal_id text primary key, enabled boolean not null);
            alter table studio_register_terminals add column if not exists workspace_id uuid;
            insert into studio_register_terminals(terminal_id,enabled) values ('StudioWeb',true) on conflict do nothing;
            create table if not exists studio_register_entries(
                id uuid primary key, session_id uuid references studio_register_sessions(id), source_id uuid not null,
                job_id uuid, kind text not null, tender integer, amount numeric(18,2) not null, actor text not null,
                reason text, reference text, posted_at_utc timestamptz not null default clock_timestamp(),
                business_date date);
            alter table studio_register_entries add column if not exists amount_tendered numeric(18,2);
            create index if not exists ix_studio_register_entries_session on studio_register_entries(session_id,posted_at_utc);
            create index if not exists ix_studio_register_entries_job on studio_register_entries(job_id,posted_at_utc);
            create index if not exists ix_studio_register_entries_date on studio_register_entries(business_date,posted_at_utc);
            create table if not exists studio_register_handovers(
                id uuid primary key, session_id uuid not null references studio_register_sessions(id),
                outgoing_cashier text not null, incoming_cashier text not null, counted_cash numeric(14,2) not null,
                expected_cash numeric(14,2) not null, note text, requested_at_utc timestamptz not null default clock_timestamp(),
                accepted_at_utc timestamptz);
            alter table studio_register_handovers add column if not exists cancelled_by text;
            alter table studio_register_handovers add column if not exists cancelled_at_utc timestamptz;
            alter table studio_register_handovers add column if not exists cancellation_note text;
            alter table studio_register_handovers add column if not exists variance_approved_by text;
            alter table studio_register_handovers add column if not exists variance_approved_at timestamptz;
            alter table studio_register_handovers add column if not exists variance_note text;
            create unique index if not exists ux_studio_register_handovers_pending
                on studio_register_handovers(session_id) where accepted_at_utc is null and cancelled_at_utc is null;
            create table if not exists studio_register_day_closes(
                business_date date primary key, signed_by text not null, note text not null,
                signed_at_utc timestamptz not null default clock_timestamp());
            create table if not exists studio_register_refund_requests(
                id uuid primary key, source_id uuid not null, source_kind text not null, requested_by text not null, status text not null,
                payload jsonb not null, requested_at_utc timestamptz not null default clock_timestamp(),
                decided_by text, decision_note text, decided_at_utc timestamptz,
                executed_by text, executed_at_utc timestamptz);
            create table if not exists studio_register_refund_decisions(
                id uuid primary key, request_id uuid not null references studio_register_refund_requests(id),
                status text not null, actor text not null, note text not null, decided_at_utc timestamptz not null default clock_timestamp());
            create unique index if not exists ux_studio_register_refund_request_pending
                on studio_register_refund_requests(source_kind,source_id) where status in ('Pending','Approved');
            create index if not exists ix_studio_register_entries_source on studio_register_entries(source_id);
            create index if not exists ix_studio_register_entries_reference on studio_register_entries(tender,lower(reference))
                where reference is not null;
            """);
        StudioCalendarStore.EnsureSchema(connection, tx);
        tx.Commit();
    }

    internal static void LockRegister(NpgsqlConnection c, NpgsqlTransaction tx)
    {
        Execute(c, tx, "select pg_advisory_xact_lock(hashtextextended('Studio:Register:Financial',0))");
        Execute(c, tx, """
            select set_config('studio.register_date',(statement_timestamp() at time zone 'America/Jamaica')::date::text,true),
                   set_config('studio.register_instant',statement_timestamp()::text,true);
            """);
    }

    internal static DateOnly BusinessDate(DateTimeOffset timestamp) =>
        DateOnly.FromDateTime(timestamp.ToOffset(TimeSpan.FromHours(-5)).DateTime);

    private static DateTimeOffset Start(DateOnly date) => new(date.ToDateTime(new TimeOnly(5, 0)), TimeSpan.Zero);

    internal static void RequirePostingDay(NpgsqlConnection c, NpgsqlTransaction tx)
    {
        if (ReadDailyClose(c, tx, StudioBusinessDays.Today(c, tx)) is not null)
            throw new InvalidOperationException("Daily Close has already been signed for today.");
    }

    internal static RegisterSession RequirePostingRegister(NpgsqlConnection c, NpgsqlTransaction tx, string? terminal, string actor)
    {
        RequirePostingDay(c, tx);
        var session = FindPostingRegister(c, tx, terminal, actor).Session
            ?? throw new InvalidOperationException("Open a register assigned to you before posting a transaction. A register with a pending handover or cash count cannot post.");
        StudioBusinessDays.RequirePosting(c, tx, session);
        return session;
    }

    internal static (RegisterSession? Session, Guid? Workspace) FindPostingRegister(NpgsqlConnection c,
        NpgsqlTransaction? tx, string? terminal, string actor, Guid? workspace = null)
    {
        using var q = Command(c, tx, $"""
            select {SessionColumns},(select t.workspace_id from studio_register_terminals t where t.terminal_id=s.terminal_id)
            from studio_register_sessions s
            where ($1::text is null or terminal_id=$1) and closed_at_utc is null and status='Open'
              and opened_at_utc >= ((case when $4::date is null then
                  (clock_timestamp() at time zone 'America/Jamaica')::date else $4::date end)::timestamp at time zone 'America/Jamaica')
              and lower(cashier_user_id)=lower($2)
              and exists(select 1 from studio_register_terminals t where t.terminal_id=s.terminal_id and t.enabled
                and ($3::uuid is null or t.workspace_id is null or t.workspace_id=$3))
              and not exists(select 1 from studio_register_handovers h where h.session_id=s.id and h.accepted_at_utc is null and h.cancelled_at_utc is null)
            order by opened_at_utc desc,s.id limit 1
            """, terminal, actor, workspace, tx is null ? null : StudioBusinessDays.Today(c, tx));
        using var r = q.ExecuteReader();
        return r.Read() ? (ReadSession(r), r.IsDBNull(10) ? null : r.GetGuid(10)) : (null, null);
    }

    internal static void PostEntry(NpgsqlConnection c, NpgsqlTransaction tx, Guid id, Guid? sessionId,
        Guid sourceId, Guid? jobId, string kind, TenderKind? tender, decimal amount, string actor,
        string? reason, string? reference, decimal? amountTendered = null)
    {
        if (kind is "Deposit" or "Settlement" or "Sale" && tender is TenderKind.Card or TenderKind.BankTransfer or TenderKind.Cheque)
        {
            reference = RequiredText(reference, "Payment reference", 200);
            using var check = Command(c, tx, """
                select exists(select 1 from studio_register_entries where tender=$1 and lower(reference)=lower($2)
                  and kind in ('Deposit','Settlement','Sale'))
                """, (int)tender.Value, reference);
            if ((bool)check.ExecuteScalar()!) throw new InvalidOperationException("This payment reference was already posted.");
        }
        if (amount < 0 && tender is not (null or TenderKind.Cash) && !string.IsNullOrWhiteSpace(reference))
        {
            using var check = Command(c, tx, """
                select exists(select 1 from studio_register_entries where tender=$1 and lower(reference)=lower($2)
                  and amount<0 and source_id<>$3 and kind in ('SaleRefund','SettlementRefund','DepositReversal'))
                """, (int)tender.Value, reference, sourceId);
            if ((bool)check.ExecuteScalar()!) throw new InvalidOperationException("This refund reference was already posted.");
        }
        Execute(c, tx, """
            insert into studio_register_entries(id,session_id,source_id,job_id,kind,tender,amount,actor,reason,reference,business_date,amount_tendered)
            select $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,posting.date + case when $11 and exists(
                select 1 from studio_register_day_closes where business_date=posting.date) then 1 else 0 end,$12::numeric
            from (select current_setting('studio.register_date')::date as date) posting
            """, id, sessionId, sourceId, jobId, kind, tender.HasValue ? (int)tender.Value : null, amount, actor, reason, reference, !sessionId.HasValue, amountTendered);
    }

    internal void MigrateRegisterHistory()
    {
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        LockRegister(c, tx);
        if (Execute(c, tx, """
            insert into studio_register_migrations values('legacy-payment-history') on conflict do nothing
            """) == 0) return;
        Execute(c, tx, """
            insert into studio_register_entries(id,session_id,source_id,job_id,kind,tender,amount,actor,reference,posted_at_utc)
            select t.id, matched.session_id, s.id,
                  case when s.reference_type='StudioJob' and s.reference_id ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then s.reference_id::uuid end,
                  case when s.applies_to_balance then 'Settlement' else 'Sale' end,
                  t.kind,t.amount,coalesce(s.cashier_user_id,''),t.reference,s.completed_at_utc
            from studio_pos_tenders t join studio_pos_sales s on s.id=t.sale_id
            cross join lateral (
                select case when count(*)=1 then (array_agg(rs.id))[1] end as session_id
                from studio_register_sessions rs where rs.terminal_id=s.terminal_id
                  and lower(rs.cashier_user_id)=lower(s.cashier_user_id)
                  and s.completed_at_utc between rs.opened_at_utc and coalesce(rs.closed_at_utc,'infinity')
            ) matched
            where s.status=2 and s.completed_at_utc is not null and s.reference_type<>'StudioMockGallery'
            on conflict(id) do nothing;

            insert into studio_register_entries(id,session_id,source_id,job_id,kind,tender,amount,actor,reason,reference,posted_at_utc)
            select rt.id, matched.session_id, r.id,
                  case when s.reference_type='StudioJob' and s.reference_id ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then s.reference_id::uuid end,
                  case when s.applies_to_balance then 'SettlementRefund' else 'SaleRefund' end,
                  rt.kind,-rt.amount,coalesce(e.recorded_by,''),r.reason,rt.reference,r.created_at_utc
            from studio_pos_refund_tenders rt join studio_pos_refunds r on r.id=rt.refund_id
            join studio_pos_sales s on s.id=r.sale_id
            left join studio_financial_events e on e.id=r.id
            cross join lateral (
                select case when count(*)=1 then (array_agg(rs.id))[1] end as session_id
                from studio_register_sessions rs where lower(rs.cashier_user_id)=lower(e.recorded_by)
                  and r.created_at_utc between rs.opened_at_utc and coalesce(rs.closed_at_utc,'infinity')
            ) matched
            on conflict(id) do nothing;

            insert into studio_register_entries(id,session_id,source_id,job_id,kind,tender,amount,actor,reason,reference,posted_at_utc)
            select d.id,matched.session_id,d.id,r.job_id,'Deposit',
                  case when lower(d.provider)='cash' then 0 when lower(d.provider)='card' then 1
                       when lower(d.provider) in ('bank','banktransfer','bank transfer') then 2 else 5 end,
                  d.amount,d.recorded_by,d.notes,d.reference,d.created_at_utc
            from studio_frontdesk_deposits d join studio_frontdesk_requests r on r.id=d.request_id
            cross join lateral (
                select case when count(*)=1 then (array_agg(rs.id))[1] end as session_id
                from studio_register_sessions rs where lower(rs.cashier_user_id)=lower(d.recorded_by)
                  and d.created_at_utc between rs.opened_at_utc and coalesce(rs.closed_at_utc,'infinity')
            ) matched
            where d.currency='JMD' and lower(d.provider)<>'demo' and d.recorded_by<>'Verified website payment'
            on conflict(id) do nothing;

            insert into studio_register_entries(id,session_id,source_id,kind,tender,amount,actor,reference,posted_at_utc)
            select id,id,id,'OpeningFloat',0,opening_float,cashier_user_id,terminal_id,opened_at_utc
            from studio_register_sessions on conflict(id) do nothing;

            update studio_register_entries
            set business_date=(posted_at_utc at time zone 'America/Jamaica')::date where business_date is null;
            """);
        using var q = Command(c, tx, $"""
            select {SessionColumns} from studio_register_sessions where closed_at_utc is not null and reconciliation is null
            """);
        List<RegisterSession> closed = [];
        using (var r = q.ExecuteReader())
            while (r.Read()) closed.Add(ReadSession(r));
        foreach (var session in closed)
        {
            var snapshot = Snapshot(c, tx, session, session.ClosedAtUtc!.Value, session.CountedCash);
            snapshot = snapshot with
            {
                ExpectedCash = session.ExpectedCash ?? snapshot.ExpectedCash,
                CashVariance = session.Variance,
                IsLegacy = true
            };
            Execute(c, tx, "update studio_register_sessions set reconciliation=$2::jsonb where id=$1",
                session.Id, JsonSerializer.Serialize(snapshot));
        }
        tx.Commit();
    }

    public RegisterSession OpenRegister(string terminalId, string cashierUserId, decimal openingFloat,
        string? overrideReason = null, bool mayOverride = false)
    {
        ValidateAmount(openingFloat);
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        LockRegister(c, tx);
        RequirePostingDay(c, tx);
        StudioBusinessDays.RequireOpening(c, tx, terminalId, cashierUserId, overrideReason, mayOverride);
        using var check = Command(c, tx, """
            select exists(select 1 from studio_register_terminals where terminal_id=$1 and enabled)
               and not exists(select 1 from studio_register_sessions where closed_at_utc is null and (terminal_id=$1 or lower(cashier_user_id)=lower($2)))
            """, terminalId, cashierUserId);
        if (!(bool)check.ExecuteScalar()!) throw new InvalidOperationException("Choose an enabled register without an active session.");
        using var instant = Command(c, tx, "select current_setting('studio.register_instant')::timestamptz");
        var openedAt = new DateTimeOffset((DateTime)instant.ExecuteScalar()!);
        var session = new RegisterSession(Guid.NewGuid(), terminalId, cashierUserId, openingFloat,
            openedAt, null, null, null, null, "Open");
        Execute(c, tx, """
            insert into studio_register_sessions(id,terminal_id,cashier_user_id,opening_float,opened_at_utc,status)
            values($1,$2,$3,$4,$5,'Open')
            """, session.Id, terminalId, cashierUserId, openingFloat, session.OpenedAtUtc);
        PostEntry(c, tx, session.Id, session.Id, session.Id, null, "OpeningFloat", TenderKind.Cash,
            openingFloat, cashierUserId, null, terminalId);
        tx.Commit();
        return session;
    }

    public IReadOnlyList<RegisterConfiguration> GetTerminals()
    {
        using var c = database.OpenConnection();
        using var q = Command(c, null, "select terminal_id,enabled,workspace_id from studio_register_terminals order by terminal_id");
        using var r = q.ExecuteReader();
        List<RegisterConfiguration> result = [];
        while (r.Read()) result.Add(new(r.GetString(0), r.GetBoolean(1), r.IsDBNull(2) ? null : r.GetGuid(2)));
        return result;
    }

    public void SaveTerminal(RegisterConfiguration settings)
    {
        var terminal = RequiredText(settings.TerminalId, "Terminal", 60);
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        LockRegister(c, tx);
        using var open = Command(c, tx, "select exists(select 1 from studio_register_sessions where terminal_id=$1 and closed_at_utc is null)", terminal);
        using var current = Command(c, tx, "select workspace_id from studio_register_terminals where terminal_id=$1", terminal);
        var existingWorkspace = current.ExecuteScalar() as Guid?;
        var workspaceId = settings.ClearWorkspace ? null : settings.WorkspaceId ?? existingWorkspace;
        if ((bool)open.ExecuteScalar()! && (!settings.Enabled || workspaceId != existingWorkspace))
            throw new InvalidOperationException("Close this register before disabling it or changing its location.");
        if (workspaceId is Guid workspace)
        {
            using var check = Command(c, tx, "select exists(select 1 from studio_workspaces where id=$1 and is_enabled)", workspace);
            if (check.ExecuteScalar() is not true) throw new ArgumentException("Select an enabled workspace for the register.");
        }
        Execute(c, tx, """
            insert into studio_register_terminals(terminal_id,enabled,workspace_id) values($1,$2,$3::uuid)
            on conflict(terminal_id) do update set enabled=excluded.enabled,workspace_id=excluded.workspace_id
            """, terminal, settings.Enabled, workspaceId);
        tx.Commit();
    }

    internal static Guid? ActiveWorkspace(NpgsqlConnection c, NpgsqlTransaction? tx, string actor, string? terminal = null) =>
        FindPostingRegister(c, tx, terminal, actor).Workspace;

    public IReadOnlyList<RegisterEntry> History(Guid sessionId, string actor, bool manager)
    {
        using var c = database.OpenConnection();
        var session = ReadRegister(c, null, sessionId);
        RequireReader(c, session, actor, manager);
        return ReadEntries(c, null, "session_id=$1", sessionId);
    }

    public IReadOnlyList<RegisterEntry> PaymentHistory(Guid jobId, bool canRefund = true)
    {
        using var c = database.OpenConnection();
        using var q = Command(c, null, """
            select e.id,null::uuid,e.id,e.job_id,e.kind,null::integer,e.amount,coalesce(e.recorded_by,''),
                e.note,e.payment_method,e.created_at_utc,s.id,false,null::uuid,null::uuid,null::numeric
            from studio_financial_events e left join studio_pos_sales s on s.id=e.id and s.status=2
            where e.job_id=$1 and lower(e.kind) in ('payment','paymentconfirmation','deposit','refund','reversal','pos sale','pos refund')
                and not exists(select 1 from studio_register_entries p where p.source_id=e.id)
            union all
            select p.id,p.session_id,p.source_id,p.job_id,p.kind,p.tender,p.amount,p.actor,p.reason,p.reference,p.posted_at_utc,
                s.id,($2 and d.id is not null and (p.session_id is not null or d.operation_id is not null) and p.kind in ('Deposit','Settlement') and p.amount > 0
                    and not exists(select 1 from studio_register_refund_requests rr
                        where rr.source_kind='Payment' and rr.source_id=p.id and rr.status in ('Pending','Approved'))
                    and p.amount > coalesce((select sum(-re.amount) from studio_register_entries re
                        join studio_register_refund_requests rr on rr.id=re.source_id where rr.source_kind='Payment'
                        and rr.source_id=p.id and rr.status='Executed'),0)),d.request_id,coalesce(d.operation_id,d.id),p.amount_tendered
            from studio_register_entries p left join studio_pos_sales s on s.id=p.source_id and s.status=2
            left join studio_frontdesk_deposits d on d.id=p.source_id
            where p.job_id=$1 order by 11 desc,1
            """, jobId, canRefund);
        return ReadEntries(q);
    }

    internal static IReadOnlyList<RegisterEntry> ReadEntries(NpgsqlConnection c, NpgsqlTransaction? tx, string filter, params object?[] args)
    {
        using var q = Command(c, tx, $"""
            select id,session_id,source_id,job_id,kind,tender,amount,actor,reason,reference,posted_at_utc,
                null::uuid,false,null::uuid,null::uuid,amount_tendered
            from studio_register_entries where {filter} order by posted_at_utc desc,id
            """, args);
        return ReadEntries(q);
    }

    private static IReadOnlyList<RegisterEntry> ReadEntries(NpgsqlCommand q)
    {
        using var r = q.ExecuteReader();
        List<RegisterEntry> entries = [];
        while (r.Read())
            entries.Add(new(r.GetGuid(0), r.IsDBNull(1) ? null : r.GetGuid(1), r.GetGuid(2),
                r.IsDBNull(3) ? null : r.GetGuid(3), r.GetString(4), r.IsDBNull(5) ? null : (TenderKind)r.GetInt32(5),
                r.GetDecimal(6), r.GetString(7), Optional(r, 8), Optional(r, 9), r.GetFieldValue<DateTimeOffset>(10))
            {
                PosSaleId = r.FieldCount > 11 && !r.IsDBNull(11) ? r.GetGuid(11) : null,
                CanRequestPaymentRefund = r.FieldCount > 12 && r.GetBoolean(12),
                BookingId = r.FieldCount > 13 && !r.IsDBNull(13) ? r.GetGuid(13) : null,
                BookingReceiptId = r.FieldCount > 14 && !r.IsDBNull(14) ? r.GetGuid(14) : null,
                AmountTendered = r.FieldCount > 15 && !r.IsDBNull(15) ? r.GetDecimal(15) : null
            });
        return entries;
    }

    public bool CanReadSession(RegisterSession session, string actor, bool manager)
    {
        if (manager || Same(actor, session.CashierUserId)) return true;
        using var c = database.OpenConnection();
        return IsHandoverParticipant(c, session.Id, actor);
    }

    private static bool IsHandoverParticipant(NpgsqlConnection c, Guid id, string actor)
    {
        using var q = Command(c, null, """
            select exists(select 1 from studio_register_handovers where session_id=$1
              and (lower(outgoing_cashier)=lower($2) or (lower(incoming_cashier)=lower($2) and cancelled_at_utc is null)))
            """, id, actor);
        return (bool)q.ExecuteScalar()!;
    }

    private static void RequireReader(NpgsqlConnection c, RegisterSession session, string actor, bool manager)
    {
        if (!manager && !Same(actor, session.CashierUserId) && !IsHandoverParticipant(c, session.Id, actor))
            throw new UnauthorizedAccessException();
    }

    public void MoveCash(Guid id, CashMovementRequest request, string actor)
    {
        ValidateAmount(request.Amount);
        if (request.Amount == 0 || request.OperationId == Guid.Empty || request.Kind is not ("CashIn" or "CashOut"))
            throw new ArgumentException("Choose Cash In or Cash Out and enter a positive amount.");
        var reason = RequiredText(request.Reason, "Reason", 500);
        var reference = RequiredText(request.Reference, "Reference", 200);
        var amount = request.Kind == "CashOut" ? -request.Amount : request.Amount;
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        LockRegister(c, tx);
        var session = ReadRegister(c, tx, id);
        RequireCashier(session, actor);
        var prior = ReadEntries(c, tx, "id=$1", request.OperationId).SingleOrDefault();
        if (prior is not null)
        {
            if (prior.SessionId != id || !Same(prior.Actor, actor) || prior.Kind != request.Kind ||
                prior.Amount != amount || prior.Reason != reason || prior.Reference != reference)
                throw new InvalidOperationException("This transaction identifier has already been used.");
            return;
        }
        if (RequirePostingRegister(c, tx, session.TerminalId, actor).Id != id)
            throw new InvalidOperationException("This register is no longer open.");
        RequireCashAvailable(c, tx, session, -amount);
        PostEntry(c, tx, request.OperationId, id, request.OperationId, null, request.Kind, TenderKind.Cash,
            amount, actor, reason, reference);
        tx.Commit();
    }

    private static RegisterSession ReadRegister(NpgsqlConnection c, NpgsqlTransaction? tx, Guid id)
    {
        using var q = Command(c, tx, $"select {SessionColumns} from studio_register_sessions where id=$1", id);
        using var r = q.ExecuteReader();
        return r.Read() ? ReadSession(r) : throw new KeyNotFoundException("Register session was not found.");
    }

    private static void RequireCashier(RegisterSession session, string actor)
    {
        if (!Same(session.CashierUserId, actor)) throw new UnauthorizedAccessException();
    }

    internal static TenderKind ExternalTender(string method) => method.Trim().ToLowerInvariant() switch
    {
        "card" => TenderKind.Card,
        "banktransfer" or "bank transfer" or "bank" => TenderKind.BankTransfer,
        _ => TenderKind.Other
    };

    internal static bool Same(string? left, string? right) => string.Equals(left, right, StringComparison.OrdinalIgnoreCase);

    internal static string RequiredText(string? value, string name, int max)
    {
        if (string.IsNullOrWhiteSpace(value) || value.Trim().Length > max)
            throw new ArgumentException($"{name} is required and must be at most {max} characters.");
        return value.Trim();
    }

    internal static void ValidateAmount(decimal amount)
    {
        if (amount < 0 || amount > 9999999999.99m || decimal.Round(amount, 2) != amount)
            throw new ArgumentException("Enter a nonnegative amount with at most two decimal places.");
    }

    internal static void RequireCashAvailable(NpgsqlConnection c, NpgsqlTransaction tx, RegisterSession session, decimal cash)
    {
        if (cash > 0 && Snapshot(c, tx, session, DateTimeOffset.UtcNow, null).ExpectedCash < cash)
            throw new InvalidOperationException("This transaction exceeds the expected cash in the register.");
    }

    private static string? Optional(NpgsqlDataReader r, int ordinal) => r.IsDBNull(ordinal) ? null : r.GetString(ordinal);

    public RegisterHandover? PendingHandover(Guid id)
    {
        using var c = database.OpenConnection();
        return ReadPendingHandover(c, null, id);
    }

    private static RegisterHandover? ReadPendingHandover(NpgsqlConnection c, NpgsqlTransaction? tx, Guid id)
    {
        using var q = Command(c, tx, """
            select outgoing_cashier,incoming_cashier,counted_cash,requested_at_utc,expected_cash,variance_approved_by
            from studio_register_handovers where session_id=$1 and accepted_at_utc is null and cancelled_at_utc is null
            """, id);
        using var r = q.ExecuteReader();
        return r.Read() ? new(r.GetString(0), r.GetString(1), r.GetDecimal(2), r.GetFieldValue<DateTimeOffset>(3), r.GetDecimal(4), Optional(r, 5)) : null;
    }

    public void BeginHandover(Guid id, HandoverRequest request, string actor)
    {
        ValidateAmount(request.CountedCash);
        var incoming = RequiredText(request.IncomingCashier, "Incoming cashier", 200);
        if (Same(incoming, actor)) throw new ArgumentException("Choose a different cashier.");
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        LockRegister(c, tx);
        var session = ReadRegister(c, tx, id);
        RequireCashier(session, actor);
        if (RequirePostingRegister(c, tx, session.TerminalId, actor).Id != id)
            throw new InvalidOperationException("Register is no longer open.");
        var expected = Snapshot(c, tx, session, DateTimeOffset.UtcNow, request.CountedCash).ExpectedCash;
        Execute(c, tx, """
            insert into studio_register_handovers(id,session_id,outgoing_cashier,incoming_cashier,counted_cash,expected_cash,note)
            values($1,$2,$3,$4,$5,$6,$7)
            """, Guid.NewGuid(), id, actor, incoming, request.CountedCash, expected, request.Note?.Trim());
        PostEntry(c, tx, Guid.NewGuid(), id, id, null, "HandoverRequested", null, request.CountedCash,
            actor, request.Note?.Trim(), incoming);
        tx.Commit();
    }

    public void AcceptHandover(Guid id, string actor)
    {
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        LockRegister(c, tx);
        var session = ReadRegister(c, tx, id);
        if (session.Status != "Open") throw new InvalidOperationException("Register is no longer open.");
        using var q = Command(c, tx, """
            update studio_register_handovers set accepted_at_utc=clock_timestamp()
            where session_id=$1 and lower(incoming_cashier)=lower($2) and accepted_at_utc is null and cancelled_at_utc is null
              and (counted_cash=expected_cash or variance_approved_by is not null)
              and not exists(select 1 from studio_register_sessions
                             where closed_at_utc is null and lower(cashier_user_id)=lower($2))
            """, id, actor);
        if (q.ExecuteNonQuery() != 1)
            throw new InvalidOperationException("The named incoming cashier can accept after variance approval and after closing any other register they operate.");
        Execute(c, tx, "update studio_register_sessions set cashier_user_id=$2 where id=$1", id, actor);
        PostEntry(c, tx, Guid.NewGuid(), id, id, null, "HandoverAccepted", null, 0, actor, null, session.CashierUserId);
        tx.Commit();
    }

    public void ApproveHandover(Guid id, string actor, string note, bool administrator = false)
    {
        note = RequiredText(note, "Approval note", 500);
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        LockRegister(c, tx);
        using var q = Command(c, tx, """
            update studio_register_handovers set variance_approved_by=$2,
                variance_approved_at=clock_timestamp(),variance_note=$3
            where session_id=$1 and accepted_at_utc is null and cancelled_at_utc is null and variance_approved_by is null
              and counted_cash<>expected_cash
              and ($4 or (lower(outgoing_cashier)<>lower($2) and lower(incoming_cashier)<>lower($2)))
            returning counted_cash-expected_cash
            """, id, actor, note, administrator);
        if (q.ExecuteScalar() is not decimal variance)
            throw new InvalidOperationException("An independent manager must approve the pending handover variance.");
        PostEntry(c, tx, Guid.NewGuid(), id, id, null, "HandoverVarianceApproved", null, variance, actor, note, null);
        tx.Commit();
    }

    public void CancelHandover(Guid id, string actor, bool manager, string note)
    {
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        LockRegister(c, tx);
        var session = ReadRegister(c, tx, id);
        if (!manager) RequireCashier(session, actor);
        using var q = Command(c, tx, """
            update studio_register_handovers set cancelled_at_utc=clock_timestamp(),cancelled_by=$2,cancellation_note=$3
            where session_id=$1 and accepted_at_utc is null and cancelled_at_utc is null
            """, id, actor, RequiredText(note, "Cancellation reason", 500));
        if (q.ExecuteNonQuery() != 1) throw new InvalidOperationException("There is no pending handover.");
        PostEntry(c, tx, Guid.NewGuid(), id, id, null, "HandoverCancelled", null, 0, actor, note, null);
        tx.Commit();
    }

    public ReconciliationSnapshot SubmitCount(Guid id, CloseRegisterRequest request, string actor, bool manager = false)
    {
        ValidateAmount(request.CountedCash);
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        LockRegister(c, tx);
        var session = ReadRegister(c, tx, id);
        if (!manager || BusinessDate(session.OpenedAtUtc) >= StudioBusinessDays.Today(c, tx))
            RequireCashier(session, actor);
        if (session.Status != "Open" || session.ClosedAtUtc is not null || ReadPendingHandover(c, tx, id) is not null)
            throw new InvalidOperationException("Resolve any pending handover before counting an open register.");
        var snapshot = Snapshot(c, tx, session, DateTimeOffset.UtcNow, request.CountedCash);
        var note = request.Note is { Length: > 500 } ? throw new ArgumentException("Count note must be at most 500 characters.") : request.Note?.Trim();
        Execute(c, tx, """
            update studio_register_sessions set status=$2,counted_cash=$3,expected_cash=$4,variance=$5,
                reconciliation=$6::jsonb,count_by=$7,close_note=$8 where id=$1
            """, id, snapshot.CashVariance == 0 ? "Counted" : "VarianceReview",
            snapshot.CountedCash, snapshot.ExpectedCash, snapshot.CashVariance, JsonSerializer.Serialize(snapshot), actor, note);
        PostEntry(c, tx, Guid.NewGuid(), id, id, null, "CashCount", null, request.CountedCash, actor, note, null);
        tx.Commit();
        return snapshot;
    }

    public void ApproveVariance(Guid id, string actor, string note, bool administrator = false)
    {
        note = RequiredText(note, "Approval note", 500);
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        LockRegister(c, tx);
        using var q = Command(c, tx, """
            update studio_register_sessions set status='Counted',variance_approved_by=$2,
                variance_approved_at=clock_timestamp(),variance_note=$3
            where id=$1 and status='VarianceReview' and closed_at_utc is null and ($4 or lower(count_by)<>lower($2))
            returning variance
            """, id, actor, note, administrator);
        if (q.ExecuteScalar() is not decimal variance)
            throw new InvalidOperationException("An independent manager must approve the pending variance.");
        PostEntry(c, tx, Guid.NewGuid(), id, id, null, "VarianceApproved", null, variance, actor, note, null);
        tx.Commit();
    }

    public RegisterCloseResult CloseRegister(Guid id, string actor, bool manager)
    {
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        LockRegister(c, tx);
        var session = ReadRegister(c, tx, id);
        var businessDate = BusinessDate(session.OpenedAtUtc);
        if (!manager)
        {
            RequireCashier(session, actor);
            if (businessDate < StudioBusinessDays.Today(c, tx))
                throw new UnauthorizedAccessException("A manager must complete an overdue register closure.");
        }
        if (session.Status != "Counted" || session.ClosedAtUtc is not null)
            throw new InvalidOperationException("Submit the cash count and resolve any variance before closing the register.");
        var snapshot = ReadSnapshot(c, tx, id) ?? throw new InvalidOperationException("The saved count was not found.");
        var closedAt = DateTimeOffset.UtcNow;
        if (businessDate < StudioBusinessDays.Today(c, tx))
            StudioBusinessDays.Audit(c, tx, businessDate, "OverdueRegisterClose", actor, session.TerminalId,
                session.Status, "Closed", "Completed register reconciliation.");
        Execute(c, tx, "update studio_register_sessions set status='Closed',closed_by=$2,closed_at_utc=$3 where id=$1",
            id, actor, closedAt);
        PostEntry(c, tx, Guid.NewGuid(), id, id, null, "RegisterClosed", null, 0, actor, null, null);
        tx.Commit();
        return new(session with { Status = "Closed", ClosedAtUtc = closedAt }, snapshot);
    }

    public ReconciliationSnapshot Reconcile(Guid id)
    {
        using var c = database.OpenConnection();
        _ = ReadRegister(c, null, id);
        var saved = ReadSnapshot(c, null, id);
        return saved ?? throw new InvalidOperationException("Submit the blind cash count before viewing reconciliation.");
    }

    private static ReconciliationSnapshot? ReadSnapshot(NpgsqlConnection c, NpgsqlTransaction? tx, Guid id)
    {
        using var q = Command(c, tx, "select reconciliation::text from studio_register_sessions where id=$1", id);
        return q.ExecuteScalar() is string json ? JsonSerializer.Deserialize<ReconciliationSnapshot>(json) : null;
    }

    internal static ReconciliationSnapshot Snapshot(NpgsqlConnection c, NpgsqlTransaction tx, RegisterSession session,
        DateTimeOffset end, decimal? counted)
    {
        var entries = ReadEntries(c, tx, "session_id=$1", session.Id);
        var tenders = PaymentMethods(entries);
        var gross = Sum(entries, "Sale");
        var refund = -Sum(entries, "SaleRefund");
        var expected = session.OpeningFloat + entries.Where(x => x.Tender == TenderKind.Cash && x.Kind != "OpeningFloat").Sum(x => x.Amount);
        return new(session.Id, session.OpenedAtUtc, end, session.OpeningFloat, gross, refund, gross - refund,
            expected, counted, counted - expected, tenders)
        {
            Deposits = Sum(entries, "Deposit") + Sum(entries, "DepositReversal"), Settlements = Sum(entries, "Settlement"),
            SettlementRefunds = -Sum(entries, "SettlementRefund"), CashIn = Sum(entries, "CashIn"), CashOut = -Sum(entries, "CashOut"),
            Financials = Finance.FinancialReports.RegisterTotals(c, tx, session.Id, null)
        };
    }

    private static decimal Sum(IReadOnlyList<RegisterEntry> entries, string kind) =>
        entries.Where(x => x.Kind == kind).Sum(x => x.Amount);

    private static IReadOnlyList<TenderReconciliation> PaymentMethods(IReadOnlyList<RegisterEntry> entries) =>
        entries.Where(x => x.Tender.HasValue && x.Kind is "Sale" or "Deposit" or "Settlement" or "SaleRefund" or "SettlementRefund" or "DepositReversal")
            .GroupBy(x => x.Tender!.Value).OrderBy(g => g.Key)
            .Select(g => new TenderReconciliation(g.Key, g.Where(x => x.Amount > 0).Sum(x => x.Amount),
                -g.Where(x => x.Amount < 0).Sum(x => x.Amount), g.Sum(x => x.Amount))).ToArray();

    public RegisterReport GetReport(DateOnly date)
    {
        using var c = database.OpenConnection();
        var entries = ReadEntries(c, null, "business_date=$1", date);
        var gross = Sum(entries, "Sale");
        var refunds = -Sum(entries, "SaleRefund");
        var variances = ListRegisters(date).Where(s => s.ClosedAtUtc is DateTimeOffset closed && BusinessDate(closed) == date).ToArray();
        return new(date, gross, refunds, gross - refunds, Sum(entries, "Deposit") + Sum(entries, "DepositReversal"), Sum(entries, "Settlement"),
            -Sum(entries, "SettlementRefund"), PaymentMethods(entries), variances, ReadDailyClose(c, null, date),
            Finance.FinancialReports.RegisterTotals(c, null, null, date));
    }

    public RegisterDailyClose SignDay(DateOnly date, string actor, string note, bool noActivity = false)
    {
        note = RequiredText(note, "Sign-off note", 500);
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        LockRegister(c, tx);
        if (date > StudioBusinessDays.Today(c, tx)) throw new ArgumentException("Choose today or a past business date.");
        var signed = ReadDailyClose(c, tx, date);
        if (signed is not null) return signed;
        StudioBusinessDays.SaveClosingSnapshot(c, tx, date);
        using var q = Command(c, tx, """
            select exists(select 1 from studio_register_sessions where closed_at_utc is null and opened_at_utc < $1),
                   exists(select 1 from studio_register_refund_requests
                          where status in ('Pending','Approved') and requested_at_utc < $1)
            """, Start(date.AddDays(1)));
        using (var r = q.ExecuteReader())
        {
            r.Read();
            if (r.GetBoolean(0)) throw new InvalidOperationException("Close all open registers before Daily Close.");
            if (r.GetBoolean(1)) throw new InvalidOperationException("Resolve pending and approved refund requests before Daily Close.");
        }
        if (noActivity)
        {
            var today = StudioBusinessDays.Today(c, tx);
            var status = StudioBusinessDays.ReadStatus(c, tx);
            if (date >= today || status.OutstandingDate != date || status.SessionId is not null)
                throw new InvalidOperationException("Choose the outstanding past business date with no register activity.");
            using var activity = Command(c, tx, """
                select exists(select 1 from studio_register_sessions where opened_at_utc >= $1 and opened_at_utc < $2)
                    or exists(select 1 from studio_register_entries where business_date=$3 and session_id is not null)
                """, Start(date), Start(date.AddDays(1)), date);
            if ((bool)activity.ExecuteScalar()!) throw new InvalidOperationException("Review the register activity and sign Daily Close.");
        }
        var operation = noActivity ? "NoActivity" : "DailyClose";
        Execute(c, tx, """
            insert into studio_register_day_closes(business_date,signed_by,note) values($1,$2,$3)
            on conflict do nothing
            """, date, actor, note);
        StudioBusinessDays.Audit(c, tx, date, operation, actor, null, noActivity ? "ClosureRequired" : "Open", noActivity ? "NoActivity" : "Closed", note);
        signed = ReadDailyClose(c, tx, date);
        tx.Commit();
        return signed!;
    }

    public void ReopenDay(string actor, string note, bool administrator)
    {
        if (!administrator) throw new UnauthorizedAccessException("Only an administrator may reopen a signed Daily Close.");
        note = RequiredText(note, "Reopening reason", 500);
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        LockRegister(c, tx);
        var today = StudioBusinessDays.Today(c, tx);
        var signed = ReadDailyClose(c, tx, today);
        if (signed is null) throw new InvalidOperationException("Only today's signed Daily Close can be reopened.");
        StudioBusinessDays.Audit(c, tx, today, "ReopenDay", actor, null, signed.State, "Open", note);
        tx.Commit();
    }

    internal const string ActiveClose = """
        select distinct on (business_date) business_date, new_state, actor, reason, occurred_at
        from studio_calendar_audit where operation in ('ReopenDay','DailyClose','NoActivity')
        order by business_date, id desc
        """;

    internal static RegisterDailyClose? ReadDailyClose(NpgsqlConnection c, NpgsqlTransaction? tx, DateOnly date)
    {
        using var q = Command(c, tx, $"""
            select coalesce(a.actor,s.signed_by),coalesce(a.reason,s.note),
                coalesce(a.occurred_at,s.signed_at_utc),coalesce(a.new_state,'Closed')
            from studio_register_day_closes s left join ({ActiveClose}) a using(business_date)
            where s.business_date=$1 and a.new_state is distinct from 'Open'
            """, date);
        using var r = q.ExecuteReader();
        return r.Read() ? new(date, r.GetString(0), r.GetString(1), r.GetFieldValue<DateTimeOffset>(2), r.GetString(3)) : null;
    }
}
