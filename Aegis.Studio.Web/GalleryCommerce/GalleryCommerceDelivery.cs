using System.Globalization;
using System.Net.Mail;
using System.Text.Json;
using Aegis.Studio.Web.Configuration;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Npgsql;
using static Aegis.Studio.Web.Workflow.WorkflowStore;

namespace Aegis.Studio.Web.GalleryCommerce;

internal sealed record GalleryLabSubmission(Guid OrderId, GalleryOrderLine[] Lines, GalleryDelivery Delivery);
internal sealed record GalleryLabStatus(string Reference, string Status, string? Tracking = null);
internal sealed record GalleryLabJob(GalleryFrozenOrder Order, string Status, string? Reference, string? Tracking, DateTimeOffset UpdatedAt);
internal sealed record GalleryLabOrderView(Guid OrderId, string Status, string? Reference, string? Tracking);

internal interface IGalleryPrintLab
{
    // The adapter must treat OrderId as its idempotency key and use the exact approved line versions and crops.
    Task<GalleryLabStatus> Submit(GalleryLabSubmission order, CancellationToken cancellationToken);
    Task<GalleryLabStatus> Status(string reference, DateTimeOffset submittedAt, CancellationToken cancellationToken);
}

internal sealed class TestGalleryPrintLab(TimeProvider time) : IGalleryPrintLab
{
    public Task<GalleryLabStatus> Submit(GalleryLabSubmission order, CancellationToken cancellationToken)
    {
        if (order.Lines.Length == 0 || order.Lines.Any(line => line.Crop is not { Valid: true } || line.Fulfillment != GalleryCommerceStore.Lab))
            throw new ArgumentException("The lab order must contain complete approved print specifications.");
        return Task.FromResult(new GalleryLabStatus("TEST-" + order.OrderId.ToString("N"), "Submitted"));
    }
    public Task<GalleryLabStatus> Status(string reference, DateTimeOffset submittedAt, CancellationToken cancellationToken) =>
        Task.FromResult(time.GetUtcNow() - submittedAt < TimeSpan.FromSeconds(15)
            ? new GalleryLabStatus(reference, "Submitted")
            : new GalleryLabStatus(reference, "Shipped", "TRACK-" + reference[5..17].ToUpperInvariant()));
}

internal sealed class GalleryLabStore(StudioDatabase database, IConfiguration? configuration = null)
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    internal GalleryLabOrderView[] Orders(Guid job)
    {
        using var connection = database.OpenConnection();
        using var query = Command(connection, null, """
            select o.id,l.status,l.lab_reference,l.tracking
            from studio_gallery_lab_orders l join studio_gallery_orders o on o.id=l.order_id where o.job_id=$1
            order by o.created_at desc,o.id desc
            """, job);
        using var row = query.ExecuteReader();
        var result = new List<GalleryLabOrderView>();
        while (row.Read()) result.Add(new(row.GetGuid(0), row.GetString(1),
            row.IsDBNull(2) ? null : row.GetString(2), row.IsDBNull(3) ? null : row.GetString(3)));
        return result.ToArray();
    }

    internal GalleryLabJob[] Pending()
    {
        using var connection = database.OpenConnection();
        using var query = Command(connection, null, """
            select o.snapshot::text,l.status,l.lab_reference,l.tracking,l.updated_at
            from studio_gallery_lab_orders l join studio_gallery_orders o on o.id=l.order_id
            where l.status in ('Queued','Submitted') and o.status='Paid'
            order by l.updated_at,l.order_id limit 30
            """);
        using var rows = query.ExecuteReader();
        var result = new List<GalleryLabJob>();
        while (rows.Read()) result.Add(new(JsonSerializer.Deserialize<GalleryFrozenOrder>(rows.GetString(0), Json)!,
            rows.GetString(1), rows.IsDBNull(2) ? null : rows.GetString(2), rows.IsDBNull(3) ? null : rows.GetString(3),
            rows.GetFieldValue<DateTimeOffset>(4)));
        return result.ToArray();
    }

    internal void Record(GalleryLabJob job, GalleryLabStatus status)
    {
        if (status.Status == job.Status || (job.Reference is not null && status.Reference != job.Reference))
            return;
        using var connection = database.OpenConnection();
        Sql(connection, null, """
            update studio_gallery_lab_orders set status=$2,lab_reference=$3,tracking=$4::text,updated_at=now()
            where order_id=$1 and status=$5
            """, job.Order.Id, status.Status, status.Reference, status.Tracking, job.Status);
    }

    internal void QueueReceipts(string testRecipient)
    {
        using var connection = database.OpenConnection();
        using var transaction = connection.BeginTransaction();
        using var query = Command(connection, transaction, """
            select o.snapshot::text,s.receipt,w.id,w.email_address
            from studio_gallery_receipt_outbox outbox join studio_gallery_orders o on o.id=outbox.order_id
              join studio_gallery_sales s on s.order_id=o.id
              join studio_jobs j on j.id=o.job_id join studio_workspaces w on w.id=j.workspace_id
            where outbox.handed_off_at is null and lower(o.snapshot->>'email')=lower($1) and w.is_enabled
            order by outbox.queued_at limit 30 for update of outbox skip locked
            """, testRecipient);
        using var rows = query.ExecuteReader();
        var receipts = new List<(GalleryFrozenOrder Order, string Reference, Guid Workspace, string Sender)>();
        while (rows.Read())
            if (!rows.IsDBNull(3) && MailAddress.TryCreate(rows.GetString(3), out var sender))
                receipts.Add((JsonSerializer.Deserialize<GalleryFrozenOrder>(rows.GetString(0), Json)!,
                    rows.GetString(1), rows.GetGuid(2), sender.Address));
        rows.Close();
        foreach (var (order, reference, workspace, sender) in receipts)
        {
            var subject = $"{InstallationBranding.CustomerName(configuration)} gallery receipt {reference}";
            var body = $"Sandbox gallery purchase\nReceipt {reference}\n\n" +
                string.Join("\n", order.Lines.Select(line => $"{line.Quantity} × {line.ProductName}")) +
                $"\n\nSubtotal: {Money(order.Price.Net)}\nTax: {Money(order.Price.Tax)}\nTotal paid: {Money(order.Price.Total)}";
            Sql(connection, transaction, """
                insert into studio_conversations(id,workspace_id,subject,contact_name,contact_address,channel,is_closed,created_at_utc,client_id)
                values($1,$2,$3,'Gallery customer',$4,'Gallery Commerce',false,now(),$5) on conflict(id) do nothing
                """, order.Id, workspace, subject, order.Email, order.Client);
            Sql(connection, transaction, """
                insert into studio_outbound_email(id,conversation_id,from_address,to_address,subject,body,status,created_at_utc,kind,
                    sent_by_user_name,sending_identity_type,delivery_channel,delivery_metadata)
                values($1,$1,$2,$3,$4,$5,'Pending',now(),'GalleryReceipt','gallery-payment','Workspace','Email','{}'::jsonb)
                on conflict(id) do nothing
                """, order.Id, sender, order.Email, subject, body);
            Sql(connection, transaction, "update studio_gallery_receipt_outbox set handed_off_at=now() where order_id=$1", order.Id);
        }
        transaction.Commit();
    }

    private static string Money(decimal amount) => $"JMD {amount.ToString("N2", CultureInfo.InvariantCulture)}";
}

internal sealed class GalleryCommerceDeliveryWorker(GalleryLabStore store, IGalleryPrintLab lab, IConfiguration configuration,
    IHostEnvironment environment, ILogger<GalleryCommerceDeliveryWorker> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (!GalleryCommerceEndpoints.Enabled(configuration, environment))
            return;
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(5));
        while (await timer.WaitForNextTickAsync(stoppingToken))
        {
            if (ExternalIntegrationIsolation.Enabled(configuration))
                continue;
            try
            {
                var recipient = configuration["GalleryCommerce:SandboxReceiptRecipient"];
                if (MailAddress.TryCreate(recipient, out var address) && configuration.GetValue<bool>("Messaging:MicrosoftGraph:Email:Enabled"))
                    store.QueueReceipts(address.Address);
                if (configuration.GetValue<bool>("GalleryCommerce:TestLabEnabled"))
                    foreach (var job in store.Pending())
                    {
                        var report = job.Reference is null
                            ? await lab.Submit(new(job.Order.Id, job.Order.Lines.Where(line => line.Fulfillment == GalleryCommerceStore.Lab).ToArray(),
                                job.Order.Delivery!), stoppingToken)
                            : await lab.Status(job.Reference, job.UpdatedAt, stoppingToken);
                        store.Record(job, report);
                    }
            }
            catch (Exception error) when (!stoppingToken.IsCancellationRequested)
            {
                logger.LogWarning("Gallery commerce delivery remains queued ({ErrorType}).", error.GetType().Name);
            }
        }
    }
}
