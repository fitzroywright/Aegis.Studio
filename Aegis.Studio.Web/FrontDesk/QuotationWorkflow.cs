using System.Globalization;
using System.Net.Mail;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Aegis.Studio.Domain.Pricing;
using Aegis.Studio.Web.Finance;
using Aegis.Studio.Web.Pos;
using Aegis.Studio.Web.Scheduling;
using Npgsql;
using static Aegis.Studio.Web.Production.CommercialTemplateStore;

namespace Aegis.Studio.Web.FrontDesk;

public enum QuotationStatus { Draft, Issued, AwaitingAcceptance, Accepted, Declined, Expired, Superseded, Cancelled, ConvertedToBooking }
public enum QuotationAction { Issue, Send, Resend, Accept, Decline, Cancel, Convert }
public sealed record QuotationLine(Guid? CatalogItemId, string Description, int Quantity, decimal? CustomUnitPrice = null, Guid? LineKey = null);
public sealed record QuotationContent(Guid ClientId, Guid WorkspaceId, string Title, QuotationLine[] Lines,
    DateTimeOffset ExpiresAt, decimal Deposit, string Currency = "JMD", DateOnly? AppointmentDate = null,
    DateTimeOffset? StartsAt = null, DateTimeOffset? EndsAt = null, string? Location = null, Guid[]? Resources = null,
    string? Terms = null, string? CustomerNotes = null, string? InternalNotes = null, string? AssignedEmployee = null,
    DiscountSelection[]? Discounts = null, Guid? TemplateId = null);
public sealed record QuotationCustomer(string Name, string? Email, string? Phone);
public sealed record QuotationTemplate(Guid Id, string Name, string Heading, string? Footer,
    string? Terms, int ValidDays, decimal DefaultDeposit, string? Instructions, string EmailSubject, string EmailBody, string? LogoUrl = null)
{
    public static QuotationTemplate Default { get; } = new(Guid.Empty, "Standard", "Studio Quotation", null, null, 14, 0,
        "Review the quotation and record your decision using the secure link.", "Quotation {reference}",
        "Hello {customer},\n\nYour quotation {reference} is ready. Review the details here:\n{link}");
}
public sealed record QuotationDocument(Guid Id, Guid SeriesId, string Reference, int Revision, bool Current,
    QuotationStatus Status, QuotationContent Content, QuotationCustomer Customer, PriceSnapshot Pricing,
    QuotationTemplate Template, string CreatedBy, DateTimeOffset CreatedAt, DateTimeOffset? IssuedAt,
    Guid? BookingId, DateTimeOffset? DecisionAt, string? DecisionMethod, string? DecisionContext,
    string? TermsVersion, DiscountAuthority RequiredAuthority, string? ApprovedBy, long EditVersion)
{
    public string NextAction => Status switch
    {
        QuotationStatus.Draft => RequiredAuthority > DiscountAuthority.Cashier && ApprovedBy is null ? "Request discount approval" : "Review and issue",
        QuotationStatus.Issued => "Send to the customer",
        QuotationStatus.AwaitingAcceptance => "Follow up with the customer",
        QuotationStatus.Accepted => "Convert to a pending booking",
        QuotationStatus.Expired or QuotationStatus.Declined => "Review for a new revision",
        QuotationStatus.ConvertedToBooking => "Continue in the booking workflow",
        _ => "No action required"
    };
}
public sealed record QuotationDecision(string? Context, long? EditVersion = null, DateOnly? Date = null,
    DateTimeOffset? StartsAt = null, DateTimeOffset? EndsAt = null, Guid[]? ResourceIds = null);

public sealed partial class StudioQuoteStore
{
    private static void MigrateQuotationWorkflow(NpgsqlConnection c, NpgsqlTransaction tx) => Execute(c, tx, """
        select pg_advisory_xact_lock(hashtextextended('StudioQuoteSchema',0));
        create sequence if not exists studio_quotation_reference_seq;
        alter table studio_client_quotes add column if not exists series_id uuid;
        alter table studio_client_quotes add column if not exists reference text;
        alter table studio_client_quotes add column if not exists revision integer not null default 1 check(revision > 0);
        alter table studio_client_quotes add column if not exists is_current boolean not null default true;
        alter table studio_client_quotes add column if not exists commercial_document jsonb;
        alter table studio_client_quotes add column if not exists expires_at timestamptz;
        alter table studio_client_quotes add column if not exists issued_at timestamptz;
        alter table studio_client_quotes add column if not exists edit_version bigint not null default 0;
        alter table studio_client_quotes add column if not exists public_token_hash bytea;
        create table if not exists studio_quotation_deliveries(
            quotation_id uuid not null references studio_client_quotes(id) on delete cascade,
            delivery_id uuid primary key references studio_outbound_email(id) on delete cascade);
        alter table studio_quotation_deliveries add column if not exists publication_edit_version bigint;
        create table if not exists studio_quotation_publication_sync(
            source text not null, series_id uuid not null, quote_id uuid not null, revision integer not null,
            edit_version bigint not null, published_at timestamptz not null, active boolean not null,
            primary key(source,series_id));
        create table if not exists studio_quotation_customer_decisions(
            id uuid primary key, quote_id uuid not null, decision text not null,
            result jsonb not null, applied_at timestamptz not null default now());
        alter table studio_client_quotes add column if not exists public_token_expires_at timestamptz;
        create unique index if not exists ux_studio_quote_current on studio_client_quotes(series_id) where is_current and series_id is not null;
        create unique index if not exists ux_studio_quote_revision on studio_client_quotes(series_id,revision) where series_id is not null;
        create unique index if not exists ux_studio_quote_token on studio_client_quotes(public_token_hash) where public_token_hash is not null;
        create unique index if not exists ux_studio_quote_conversion on studio_client_quotes(request_id) where request_id is not null;
        create index if not exists ix_studio_quote_search on studio_client_quotes(status,expires_at,created_at_utc) where is_current;
        create index if not exists ix_studio_quote_workspace on studio_client_quotes(((payload->>'workspaceId')::uuid),created_at_utc);
        create table if not exists studio_quotation_discount_redemptions(
            quotation_id uuid not null references studio_client_quotes(id) on delete cascade,rule_id uuid not null,
            redeemed_at timestamptz not null default now(),primary key(rule_id,quotation_id));
        create table if not exists studio_quotation_templates(id uuid primary key,definition jsonb not null,updated_by text not null,updated_at timestamptz not null default now());
        """);

    public QuotationDocument[] ListCommercial(Guid[] workspaces, Guid? client = null, Guid? series = null)
    {
        using var c = db.OpenConnection();
        using var q = Command(c, null, """
            select commercial_document::text from studio_client_quotes
            where commercial_document is not null and (payload->>'workspaceId')::uuid=any($1)
                and ($2::uuid is null or client_id=$2) and ($3::uuid is null or series_id=$3)
                and (is_current or $3 is not null)
            order by created_at_utc desc, revision desc
            """, workspaces, client, series);
        var result = new List<QuotationDocument>();
        using var r = q.ExecuteReader();
        while (r.Read()) result.Add(Effective(Deserialize(r.GetString(0)), DateTimeOffset.UtcNow));
        return result.ToArray();
    }

    public QuotationDocument GetCommercial(Guid id)
    {
        using var c = db.OpenConnection();
        return Effective(ReadCommercial(c, null, id) ?? throw new KeyNotFoundException(), DateTimeOffset.UtcNow);
    }

    private static QuotationDocument? ReadCommercial(NpgsqlConnection c, NpgsqlTransaction? tx, Guid id, bool locked = false)
    {
        using var q = Command(c, tx, "select commercial_document::text from studio_client_quotes where id=$1" + (locked ? " for update" : ""), id);
        return q.ExecuteScalar() is string value ? Deserialize(value) : null;
    }

    public QuotationDocument SaveCommercial(QuotationContent content, string actor, bool priceOverride, bool discount,
        Guid? priorId = null, long? version = null, bool revise = false)
    {
        using var c = db.OpenConnection();
        using var tx = c.BeginTransaction();
        var now = DateTimeOffset.UtcNow;
        QuotationDocument? prior = null;
        if (priorId is Guid id)
        {
            prior = ReadCommercial(c, tx, id, locked: true) ?? throw new KeyNotFoundException();
            if (prior.Content.WorkspaceId != content.WorkspaceId || prior.Content.ClientId != content.ClientId)
                throw new ArgumentException("A quotation revision retains its customer and workspace.");
            if (!prior.Current || version != prior.EditVersion)
                throw new InvalidOperationException("This quotation has changed. Open its current revision.");
            if (revise ? prior.Status is QuotationStatus.Draft or QuotationStatus.ConvertedToBooking or QuotationStatus.Cancelled
                : prior.Status != QuotationStatus.Draft)
                throw new InvalidOperationException("Choose a valid quotation revision or edit action.");
        }

        if (content.Lines is not { Length: > 0 and <= 100 } ||
            content.Lines.Any(l => l.Quantity is < 1 or > 100000 || l.CustomUnitPrice is < 0 or > 999999999 ||
                (l.Description?.Length ?? 0) > 500 || (l.CatalogItemId is null && string.IsNullOrWhiteSpace(l.Description))) ||
            string.IsNullOrWhiteSpace(content.Title) || content.Title.Length > 160 || content.ExpiresAt <= now ||
            (content.Terms?.Length ?? 0) > 12000 || (content.Location?.Length ?? 0) > 500 ||
            (content.CustomerNotes?.Length ?? 0) > 4000 || (content.InternalNotes?.Length ?? 0) > 4000 ||
            (content.AssignedEmployee?.Length ?? 0) > 200 || content.StartsAt.HasValue != content.EndsAt.HasValue ||
            content.StartsAt >= content.EndsAt || content.Resources?.Length > 100 ||
            content.Deposit < 0 || content.Deposit != decimal.Round(content.Deposit, 2))
            throw new ArgumentException("Supply valid quotation lines, expiry, deposit and appointment details.");
        if (!priceOverride && content.Lines.Any(l => l.CustomUnitPrice.HasValue || l.CatalogItemId is null))
            throw new UnauthorizedAccessException("Custom pricing requires permission.");

        if (Scalar(c, tx, "select id from studio_workspaces where id=$1 and is_enabled", content.WorkspaceId) is null)
            throw new ArgumentException("Select an active workspace.");
        if (!string.IsNullOrWhiteSpace(content.AssignedEmployee) &&
            Scalar(c, tx, "select exists(select 1 from studio_employees where lower(user_name)=lower($1) and is_active and is_assignable)",
                content.AssignedEmployee) is not true)
            throw new ArgumentException("Select an active, assignable employee.");
        QuotationCustomer customer;
        using (var q = Command(c, tx, "select display_name,email,phone from studio_clients where id=$1", content.ClientId))
        using (var row = q.ExecuteReader())
        {
            if (!row.Read()) throw new KeyNotFoundException("Customer was not found.");
            customer = new(row.GetString(0), row.IsDBNull(1) ? null : row.GetString(1), row.IsDBNull(2) ? null : row.GetString(2));
        }
        var template = content.TemplateId is Guid templateId
            ? Templates().SingleOrDefault(t => t.Id == templateId) ?? throw new ArgumentException("Select an available quotation template.")
            : QuotationTemplate.Default;
        var config = PricingConfigurationStore.Get(c, tx);
        var catalogue = new PosCatalogStore(db).GetAll(true).ToDictionary(p => p.Id);
        var lines = new List<StudioPriceLine>();
        var descriptions = new List<QuotationLine>();
        var keys = new HashSet<Guid>();
        foreach (var line in content.Lines)
        {
            Guid key = line.LineKey ?? Guid.NewGuid();
            if (key == Guid.Empty || !keys.Add(key)) throw new ArgumentException("Quotation line identifiers must be unique.");
            if (line.CatalogItemId is Guid catalogId)
            {
                var product = catalogue.GetValueOrDefault(catalogId);
                if (product is not { IsActive: true }) throw new ArgumentException("A catalogue item is unavailable.");
                lines.Add(new(StudioPricing.CatalogueLine(config, catalogue, product, key, line.CustomUnitPrice,
                    line.Quantity, StudioPricing.BusinessDate(now), content.WorkspaceId), product));
                descriptions.Add(line with { Description = string.IsNullOrWhiteSpace(line.Description) ? product.Name : line.Description.Trim(), LineKey = key });
            }
            else
            {
                var value = line.CustomUnitPrice ?? throw new ArgumentException("Enter a unit price for custom lines.");
                lines.Add(new(new(key, value, line.Quantity, new(TaxTreatment.Unrecorded)), null));
                descriptions.Add(line with { Description = line.Description.Trim(), LineKey = key });
            }
        }
        if (content.Discounts?.Any(x => x.LineId is Guid key && !keys.Contains(key)) == true)
            throw new ArgumentException("The discount line is absent from the quotation.");
        var result = StudioPricing.Calculate(config, lines, content.Discounts ?? [], actor, discount, content.ClientId, content.WorkspaceId, now, content.Currency);
        if (result.Snapshot.Total > 999999999m || content.Deposit > result.Snapshot.Total)
            throw new ArgumentException("The deposit cannot exceed the agreed total.");
        content = content with { Lines = descriptions.ToArray(), Title = content.Title.Trim(), Terms = content.Terms ?? template.Terms };
        var quoteId = !revise && prior is not null ? prior.Id : Guid.NewGuid();
        var reference = prior?.Reference ?? "Q-" + ((long)Scalar(c, tx, "select nextval('studio_quotation_reference_seq')")!).ToString("D6", CultureInfo.InvariantCulture);
        var document = new QuotationDocument(quoteId, prior?.SeriesId ?? quoteId, reference, prior is null ? 1 : prior.Revision + (revise ? 1 : 0),
            true, QuotationStatus.Draft, content, customer, result.Snapshot, template, prior is null || revise ? actor : prior.CreatedBy,
            prior is null || revise ? now : prior.CreatedAt, null, null, null, null, null, null, result.Authority, null,
            prior is not null && !revise ? prior.EditVersion + 1 : 0);
        if (prior is not null && revise)
        {
            SaveState(c, tx, prior with { Current = false, Status = QuotationStatus.Superseded, EditVersion = prior.EditVersion + 1 });
            RevokeToken(c, tx, prior.Id);
        }
        StoreCommercial(c, tx, document);
        tx.Commit();
        return document;
    }

    internal static void StoreCommercial(NpgsqlConnection c, NpgsqlTransaction tx, QuotationDocument quote) => Execute(c, tx, """
        insert into studio_client_quotes(id,client_id,payload,total,status,created_by,created_at_utc,series_id,reference,revision,
            is_current,commercial_document,expires_at,issued_at,edit_version)
        values($1,$2,$3::jsonb,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14::timestamptz,$15)
        on conflict(id) do update set payload=excluded.payload,total=excluded.total,commercial_document=excluded.commercial_document,
            expires_at=excluded.expires_at,edit_version=excluded.edit_version
        """, quote.Id, quote.Content.ClientId, JsonSerializer.Serialize(quote.Content, JsonOptions), quote.Pricing.Total,
        quote.Status.ToString(), quote.CreatedBy, quote.CreatedAt, quote.SeriesId, quote.Reference, quote.Revision, quote.Current,
        JsonSerializer.Serialize(quote, JsonOptions), quote.Content.ExpiresAt.ToUniversalTime(), quote.IssuedAt, quote.EditVersion);

    internal static void SaveState(NpgsqlConnection c, NpgsqlTransaction tx, QuotationDocument quote) => Execute(c, tx, """
        update studio_client_quotes set status=$2,commercial_document=$3::jsonb,is_current=$4,issued_at=$5::timestamptz,
            request_id=$6::uuid,edit_version=$7 where id=$1
        """, quote.Id, quote.Status.ToString(), JsonSerializer.Serialize(quote, JsonOptions), quote.Current,
        quote.IssuedAt, quote.BookingId, quote.EditVersion);

    public QuotationDocument ApproveCommercial(Guid id, string actor, bool manager, long version, bool administrator = false)
    {
        using var c = db.OpenConnection();
        using var tx = c.BeginTransaction();
        var quote = ReadCommercial(c, tx, id, locked: true) ?? throw new KeyNotFoundException();
        if (quote.Status != QuotationStatus.Draft || quote.EditVersion != version || !quote.Current)
            throw new InvalidOperationException("The draft has changed.");
        if (quote.RequiredAuthority == DiscountAuthority.Cashier ||
            (!administrator && (quote.CreatedBy.Equals(actor, StringComparison.OrdinalIgnoreCase) ||
                quote.Pricing.Lines.SelectMany(l => l.Discounts).Any(d => string.Equals(d.Input.AppliedBy, actor, StringComparison.OrdinalIgnoreCase)) ||
                (quote.RequiredAuthority == DiscountAuthority.Manager && !manager))))
            throw new UnauthorizedAccessException("Choose an independent approver with the required authority.");
        if (quote.ApprovedBy is not null) return quote;
        quote = quote with
        {
            ApprovedBy = actor,
            EditVersion = quote.EditVersion + 1,
            Pricing = quote.Pricing with
            {
                Lines = quote.Pricing.Lines.Select(l => l with
                {
                    Discounts = l.Discounts.Select(d => d with { Input = d.Input with { ApprovedBy = actor, ApprovalId = quote.Id } }).ToArray()
                }).ToArray()
            }
        };
        SaveState(c, tx, quote);
        tx.Commit();
        return quote;
    }

    public QuotationDocument Act(Guid id, QuotationAction action, QuotationDecision decision, string actor, string? publicSite,
        ScheduleStore? schedule = null, string? publicToken = null, bool waitForPublication = false)
        => ActCore(id, action, decision, actor, publicSite, schedule, publicToken, waitForPublication, null);

    internal QuotationDocument ApplyWebsiteDecision(WebsiteQuotationDecision decision)
        => ActCore(decision.QuoteId, decision.Decision == "accept" ? QuotationAction.Accept : QuotationAction.Decline,
            new(null, decision.EditVersion), "Customer", null, null, null, false, decision);

    private QuotationDocument ActCore(Guid id, QuotationAction action, QuotationDecision decision, string actor,
        string? publicSite, ScheduleStore? schedule, string? publicToken, bool waitForPublication,
        WebsiteQuotationDecision? websiteDecision)
    {
        using var c = db.OpenConnection();
        using var tx = c.BeginTransaction();
        var now = DateTimeOffset.UtcNow;
        var quote = Effective(ReadCommercial(c, tx, id, locked: true) ?? throw new KeyNotFoundException(), now);
        bool customerDecision = publicToken is not null || websiteDecision is not null;
        if (websiteDecision is { } incoming)
        {
            if (incoming.Id == Guid.Empty || incoming.Decision is not ("accept" or "decline"))
                throw new ArgumentException("Invalid website quotation decision.");
            using var replay = Command(c, tx, """
                select result::text from studio_quotation_customer_decisions
                where id=$1 and quote_id=$2 and decision=$3
                """, incoming.Id, quote.Id, incoming.Decision);
            if (replay.ExecuteScalar() is string prior) return Deserialize(prior);
            if (quote.SeriesId != incoming.SeriesId || quote.Revision != incoming.Revision ||
                quote.EditVersion != incoming.EditVersion || quote.Status != QuotationStatus.AwaitingAcceptance ||
                !quote.Current || incoming.GrantHash.Length != 64 || !incoming.GrantHash.All(char.IsAsciiHexDigit) ||
                FindTokenHash(c, tx, Convert.FromHexString(incoming.GrantHash)) != id)
                throw new InvalidOperationException("The quotation is no longer available for this decision.");
        }
        if (publicToken is not null)
        {
            if (action is not (QuotationAction.Accept or QuotationAction.Decline) || FindToken(c, tx, publicToken) != id)
                throw new KeyNotFoundException();
        }
        if (!quote.Current) throw new InvalidOperationException("Only the current quotation can be acted on.");
        if ((action == QuotationAction.Convert && quote.Status == QuotationStatus.ConvertedToBooking) ||
            (action == QuotationAction.Accept && quote.Status == QuotationStatus.Accepted) ||
            (action == QuotationAction.Decline && quote.Status == QuotationStatus.Declined)) return quote;
        if (decision.EditVersion.HasValue && decision.EditVersion != quote.EditVersion)
            throw new InvalidOperationException("The quotation changed. Open the current version.");
        var status = Transition(quote.Status, action);
        if (quote.RequiredAuthority > DiscountAuthority.Cashier && quote.ApprovedBy is null && action != QuotationAction.Cancel)
            throw new InvalidOperationException("An authorized employee must approve the discount before issue.");

        if (action is QuotationAction.Send or QuotationAction.Resend)
            QueueDelivery(c, tx, quote, actor, publicSite, now, waitForPublication);
        if (action is QuotationAction.Accept or QuotationAction.Decline)
        {
            if (!customerDecision && (string.IsNullOrWhiteSpace(decision.Context) || decision.Context.Length > 500))
                throw new ArgumentException("Record how the customer communicated their decision.");
            quote = quote with { DecisionAt = now, DecisionMethod = customerDecision ? "Secure quotation link" : "Staff recorded",
                DecisionContext = customerDecision ? $"Link issued to {quote.Customer.Email}" : $"{actor} / {decision.Context!.Trim()}" };
            if (action == QuotationAction.Accept)
            {
                foreach (var ruleId in DiscountRedemptions.Validate(c, tx, quote.Pricing, now))
                    Execute(c, tx, "insert into studio_quotation_discount_redemptions(quotation_id,rule_id) values($1,$2)", quote.Id, ruleId);
            }
            NotifyDecision(c, tx, quote, status);
        }
        if (action == QuotationAction.Convert)
        {
            var booking = ConvertCommercial(c, tx, quote, decision, actor, schedule);
            quote = quote with { BookingId = booking };
        }
        if (action is QuotationAction.Cancel or QuotationAction.Convert) RevokeToken(c, tx, id);
        quote = quote with { Status = status, EditVersion = quote.EditVersion + 1, IssuedAt = quote.IssuedAt ??
            (action is QuotationAction.Issue or QuotationAction.Send ? now : null), TermsVersion = quote.TermsVersion ??
            Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(quote.Content.Terms ?? ""))) };
        SaveState(c, tx, quote);
        if (websiteDecision is { } applied)
            Execute(c, tx, """
                insert into studio_quotation_customer_decisions(id,quote_id,decision,result) values($1,$2,$3,$4::jsonb)
                """, applied.Id, quote.Id, applied.Decision, JsonSerializer.Serialize(quote, JsonOptions));
        tx.Commit();
        return quote;
    }

    internal static QuotationStatus Transition(QuotationStatus status, QuotationAction action) => (status, action) switch
    {
        (QuotationStatus.Draft, QuotationAction.Issue) => QuotationStatus.Issued,
        (QuotationStatus.Draft or QuotationStatus.Issued, QuotationAction.Send) => QuotationStatus.AwaitingAcceptance,
        (QuotationStatus.AwaitingAcceptance, QuotationAction.Resend) => QuotationStatus.AwaitingAcceptance,
        (QuotationStatus.Issued or QuotationStatus.AwaitingAcceptance, QuotationAction.Accept) => QuotationStatus.Accepted,
        (QuotationStatus.Issued or QuotationStatus.AwaitingAcceptance, QuotationAction.Decline) => QuotationStatus.Declined,
        (QuotationStatus.Draft or QuotationStatus.Issued or QuotationStatus.AwaitingAcceptance or QuotationStatus.Accepted, QuotationAction.Cancel) => QuotationStatus.Cancelled,
        (QuotationStatus.Accepted, QuotationAction.Convert) => QuotationStatus.ConvertedToBooking,
        _ => throw new InvalidOperationException("This action is unavailable for the current quotation status.")
    };

    internal static void ExpireCommercial(NpgsqlConnection c, NpgsqlTransaction tx) => Execute(c, tx, """
        update studio_client_quotes set status='Expired', edit_version=edit_version+1,public_token_hash=null,public_token_expires_at=null,
            commercial_document=jsonb_set(jsonb_set(commercial_document,'{status}',to_jsonb($1::integer)),'{editVersion}',to_jsonb(edit_version+1))
        where commercial_document is not null and is_current and expires_at<=now() and status in ('Draft','Issued','AwaitingAcceptance')
        """, (int)QuotationStatus.Expired);

    private static QuotationDocument Effective(QuotationDocument quote, DateTimeOffset now) =>
        quote.Content.ExpiresAt <= now && quote.Status is QuotationStatus.Draft or QuotationStatus.Issued or QuotationStatus.AwaitingAcceptance
            ? quote with { Status = QuotationStatus.Expired } : quote;

    private static QuotationDocument Deserialize(string json) => JsonSerializer.Deserialize<QuotationDocument>(json, JsonOptions)!;

    private static void QueueDelivery(NpgsqlConnection c, NpgsqlTransaction tx, QuotationDocument quote, string actor,
        string? publicSite, DateTimeOffset now, bool waitForPublication)
    {
        if (!MailAddress.TryCreate(quote.Customer.Email, out _))
            throw new ArgumentException("The customer needs a valid email address. Update the customer and save a new draft.");
        if (!Uri.TryCreate(publicSite, UriKind.Absolute, out var origin) || origin.Scheme != "https" || origin.UserInfo.Length > 0)
            throw new InvalidOperationException("Configure the public website HTTPS URL before sending quotations.");
        if (Scalar(c, tx, "select studio_crm_channel_allowed($1,'Email')", quote.Content.ClientId) is not true)
            throw new ArgumentException("Customer communication preferences block email.");
        string token = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
        string link = new Uri(origin, "quotation/#" + token).AbsoluteUri;
        var expires = quote.Content.ExpiresAt < now.AddDays(30) ? quote.Content.ExpiresAt : now.AddDays(30);
        string Expand(string value) => value.Replace("{reference}", quote.Reference, StringComparison.Ordinal)
            .Replace("{customer}", quote.Customer.Name, StringComparison.Ordinal).Replace("{link}", link, StringComparison.Ordinal);
        var body = Expand(quote.Template.EmailBody);
        if (!body.Contains(link, StringComparison.Ordinal)) body += "\n\n" + link;
        string from = Scalar(c, tx, "select email_address from studio_workspaces where id=$1 and is_enabled", quote.Content.WorkspaceId) as string
            ?? throw new InvalidOperationException("Configure a workspace email address before sending quotations.");
        if (!MailAddress.TryCreate(from, out _)) throw new InvalidOperationException("Configure a valid workspace email address.");
        string subject = Expand(quote.Template.EmailSubject);
        var conversation = quote.SeriesId;
        Execute(c, tx, """
            insert into studio_conversations(id,workspace_id,subject,contact_name,contact_address,channel,is_closed,created_at_utc,client_id)
            values($1,$2,$3,$4,$5,'Quotation',false,now(),$6) on conflict(id) do nothing
            """, conversation, quote.Content.WorkspaceId, $"{quote.Reference} · {quote.Content.Title}", quote.Customer.Name,
            quote.Customer.Email, quote.Content.ClientId);
        var delivery = Guid.NewGuid();
        Execute(c, tx, """
            insert into studio_messages(id,conversation_id,author_user_name,author_display_name,visibility,body,created_at_utc)
            values($1,$2,$3,$3,'Internal',$4,now())
            """, Guid.NewGuid(), conversation, actor, $"Queued {quote.Reference} revision {quote.Revision} for customer delivery.");
        Execute(c, tx, """
            insert into studio_outbound_email(id,conversation_id,from_address,to_address,subject,body,status,created_at_utc,kind,
                sent_by_user_name,sending_identity_type,delivery_channel,delivery_metadata)
            values($1,$2,$3,$4,$5,$6,$8,now(),'ClientQuote',$7,'Workspace','Email','{}'::jsonb)
            """, delivery, conversation, from, quote.Customer.Email, subject, body, actor,
            waitForPublication ? "WaitingForQuotationPublication" : "Pending");
        Execute(c, tx, """
            insert into studio_quotation_deliveries(quotation_id,delivery_id,publication_edit_version) values($1,$2,$3)
            """, quote.Id, delivery, waitForPublication ? quote.EditVersion + 1 : (object)DBNull.Value);
        Execute(c, tx, """
            update studio_client_quotes set public_token_hash=$2,public_token_expires_at=$3 where id=$1
            """, quote.Id, HashToken(token), expires.ToUniversalTime());
    }

    private static void NotifyDecision(NpgsqlConnection c, NpgsqlTransaction tx, QuotationDocument quote, QuotationStatus status)
    {
        var recipients = new[] { quote.CreatedBy, quote.Content.AssignedEmployee }.OfType<string>().Distinct(StringComparer.OrdinalIgnoreCase);
        foreach (var recipient in recipients)
            Execute(c, tx, """
                insert into studio_notifications(id,user_name,channel,event_type,subject,body,reference_type,reference_id,status,is_read,created_at_utc)
                values($1,$2,'InApp','ClientQuoteDecision',$3,$4,'ClientQuote',$5,'Delivered',false,now())
                """, Guid.NewGuid(), recipient, $"{quote.Reference} {status}", $"{quote.Customer.Name} — {quote.Content.Title}", quote.Id.ToString("D"));
    }

    private static byte[] HashToken(string token) => SHA256.HashData(Encoding.ASCII.GetBytes(token));

    private static Guid? FindToken(NpgsqlConnection c, NpgsqlTransaction? tx, string token)
    {
        if (token.Length != 64 || !token.All(char.IsAsciiHexDigit)) return null;
        return FindTokenHash(c, tx, HashToken(token));
    }

    private static Guid? FindTokenHash(NpgsqlConnection c, NpgsqlTransaction? tx, byte[] hash)
    {
        using var q = Command(c, tx, """
            select id from studio_client_quotes where public_token_hash=$1 and is_current and public_token_expires_at>now()
                and status in ('AwaitingAcceptance','Accepted','Declined')
            """, hash);
        return q.ExecuteScalar() as Guid?;
    }

    public QuotationDocument FromToken(string token)
    {
        using var c = db.OpenConnection();
        var id = FindToken(c, null, token) ?? throw new KeyNotFoundException();
        var quote = ReadCommercial(c, null, id) ?? throw new KeyNotFoundException();
        if (!quote.Current || FindToken(c, null, token) != id) throw new KeyNotFoundException();
        return Effective(quote, DateTimeOffset.UtcNow);
    }

    private static void RevokeToken(NpgsqlConnection c, NpgsqlTransaction tx, Guid id) =>
        Execute(c, tx, "update studio_client_quotes set public_token_hash=null,public_token_expires_at=null where id=$1", id);

    internal static Guid ConvertCommercial(NpgsqlConnection c, NpgsqlTransaction tx, QuotationDocument quote,
        QuotationDecision decision, string actor, ScheduleStore? schedule)
    {
        var content = quote.Content;
        var start = decision.StartsAt ?? content.StartsAt;
        var end = decision.EndsAt ?? content.EndsAt;
        var resources = decision.ResourceIds ?? content.Resources ?? [];
        var date = decision.Date ?? (start.HasValue ? StudioPricing.BusinessDate(start.Value) : content.AppointmentDate);
        if (date is null || date < StudioPricing.BusinessDate(DateTimeOffset.UtcNow))
            throw new ArgumentException("Select a future appointment date or a date for the pending booking.");
        if (start.HasValue && (end is null || start <= DateTimeOffset.UtcNow ||
            resources.Length > 0 && (schedule is null || schedule.FindConflicts(start.Value, end.Value, resources, null).Count > 0)))
            throw new ArgumentException("The proposed slot is unavailable. Choose another time or leave scheduling pending.");
        if (quote.Pricing.Currency != "JMD")
            throw new ArgumentException("The Studio deposit ledger currently requires JMD for booking conversion.");
        var notes = string.Join("\n", new[] { content.CustomerNotes, content.InternalNotes }.Where(s => !string.IsNullOrWhiteSpace(s)));
        var conversation = Scalar(c, tx, "select id from studio_conversations where id=$1 and job_id is null for update", quote.SeriesId) as Guid?;
        var request = new PendingBookingRequest(content.WorkspaceId, quote.Customer.Name, quote.Customer.Email ?? "", content.Title, date.Value,
            content.Deposit, quote.Pricing.Currency, notes, ConversationId: conversation, ClientId: content.ClientId, ExternalBookingId: quote.Reference,
            StartsAtUtc: start, EndsAtUtc: end, Location: content.Location, ClientPhone: quote.Customer.Phone, BookingSource: "Quotation",
            SelectedServiceIds: content.Lines.Select(l => l.CatalogItemId).OfType<Guid>().Distinct().ToArray(),
            QuotationId: quote.Id, QuotationReference: quote.Reference, AgreedPricing: quote.Pricing,
            AgreedLines: content.Lines, ProposedResourceIds: resources);
        var (booking, job) = FrontDeskBookingRequestStore.InsertPending(c, tx, request, actor);
        Execute(c, tx, """
            insert into studio_financial_events(id,job_id,kind,amount,note,recorded_by,created_at_utc)
            values($1,$2,'Charge',$3,$4,$5,now())
            """, quote.Id, job, quote.Pricing.Total, $"Accepted {quote.Reference} revision {quote.Revision}; agreed pricing and tax retained.", actor);
        return booking;
    }

    public object[] Communications(Guid id)
    {
        using var c = db.OpenConnection();
        using var q = Command(c, null, """
            select e.created_at_utc,e.status,e.last_error from studio_quotation_deliveries d
            join studio_outbound_email e on e.id=d.delivery_id
            where d.quotation_id=$1 order by e.created_at_utc desc
            """, id);
        using var r = q.ExecuteReader();
        var history = new List<object>();
        while (r.Read())
            history.Add(new { At = r.GetFieldValue<DateTimeOffset>(0), Status = r.GetString(1), Error = r.IsDBNull(2) ? null : r.GetString(2) });
        return history.ToArray();
    }

    public QuotationTemplate[] Templates()
    {
        using var c = db.OpenConnection();
        using var q = Command(c, null, "select definition::text from studio_quotation_templates order by definition->>'name'");
        using var r = q.ExecuteReader();
        var result = new List<QuotationTemplate> { QuotationTemplate.Default };
        while (r.Read()) result.Add(JsonSerializer.Deserialize<QuotationTemplate>(r.GetString(0), JsonOptions)!);
        return result.ToArray();
    }

    public QuotationTemplate SaveTemplate(QuotationTemplate template, string actor)
    {
        if (string.IsNullOrWhiteSpace(template.Name) || template.Name.Length > 120 || string.IsNullOrWhiteSpace(template.Heading) ||
            template.Heading.Length > 160 || template.ValidDays is < 1 or > 365 || template.DefaultDeposit < 0 ||
            string.IsNullOrWhiteSpace(template.EmailSubject) || template.EmailSubject.Length > 250 ||
            string.IsNullOrWhiteSpace(template.EmailBody) || template.EmailBody.Length > 12000 ||
            template.Terms?.Length > 12000 || template.Instructions?.Length > 4000 || template.Footer?.Length > 1000 ||
            (template.LogoUrl is { Length: > 0 } logo && (!logo.StartsWith("/assets/", StringComparison.Ordinal) ||
                Path.GetFileName(logo) != logo[8..] || !logo.EndsWith(".png", StringComparison.OrdinalIgnoreCase))))
            throw new ArgumentException("Supply a template name, heading, expiry, and email text within the allowed limits.");
        if (template.Id == Guid.Empty) template = template with { Id = Guid.NewGuid() };
        using var c = db.OpenConnection();
        Execute(c, null, """
            insert into studio_quotation_templates(id,definition,updated_by) values($1,$2::jsonb,$3)
            on conflict(id) do update set definition=excluded.definition,updated_by=excluded.updated_by,updated_at=now()
            """, template.Id, JsonSerializer.Serialize(template, JsonOptions), actor);
        return template;
    }

    private static object? Scalar(NpgsqlConnection c, NpgsqlTransaction tx, string sql, params object?[] values)
    {
        using var q = Command(c, tx, sql, values);
        return q.ExecuteScalar();
    }
}
