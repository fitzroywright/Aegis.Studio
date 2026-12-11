using System.Text;
using System.Text.Json;
using Aegis.Studio.Domain.Pricing;
using Aegis.Studio.Web.Finance;
using Aegis.Pos.Core;
using Aegis.Studio.Web.Configuration;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Npgsql;

namespace Aegis.Studio.Web.Pos;

public sealed class PosReceiptStore
{
    private readonly StudioDatabase database;
    private readonly string customerName;

    public PosReceiptStore(StudioDatabase database, IConfiguration? configuration = null)
    {
        this.database = database;
        customerName = InstallationBranding.CustomerName(configuration);
    }

    public PosReceiptDocument GetOrCreate(Sale sale, StudioJob? job, string cashierUserId)
    {
        using var receiptLock = new PosOperationLock(database, $"POSReceipt:{sale.Id:D}");
        PosReceiptDocument? existing = GetBySale(sale.Id);
        if (existing is not null) return existing;
        string receiptNumber = $"POS-{(sale.CompletedAtUtc ?? sale.CreatedAtUtc):yyyyMMdd}-{sale.Id.ToString("N")[..8].ToUpperInvariant()}";
        PosReceiptDocument receipt = new(Guid.NewGuid(),sale.Id,StudioPosStore.GetJobId(sale),receiptNumber,job?.ClientName ?? "Walk-in",job?.Title ?? string.Empty,cashierUserId,"JMD",sale.Lines.Select(x=>new PosReceiptLine(x.Description,x.Quantity,x.UnitPrice,x.Total,x.Id)).ToList(),sale.Tenders.Select(x=>new PosReceiptTender(x.Kind.ToString(),x.Amount,x.Reference)).ToList(),sale.Total,sale.CompletedAtUtc??DateTimeOffset.UtcNow);
        using NpgsqlConnection connection=database.OpenConnection(); using NpgsqlTransaction transaction=connection.BeginTransaction();
        using(NpgsqlCommand command=connection.CreateCommand()){command.Transaction=transaction;command.CommandText="insert into studio_pos_receipts(id,sale_id,job_id,receipt_number,client_name,job_title,cashier_user_id,currency,total,created_at_utc) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)";object?[] values=[receipt.Id,receipt.SaleId,receipt.JobId,receipt.ReceiptNumber,receipt.ClientName,receipt.JobTitle,receipt.CashierUserId,receipt.Currency,receipt.Total,receipt.CreatedAtUtc];foreach(object? value in values)command.Parameters.AddWithValue(value??DBNull.Value);command.ExecuteNonQuery();}
        int index=0; foreach(PosReceiptLine line in receipt.Lines){using NpgsqlCommand command=connection.CreateCommand();command.Transaction=transaction;command.CommandText="insert into studio_pos_receipt_lines(id,receipt_id,description,quantity,unit_price,total,sort_order,source_sale_line_id) values ($1,$2,$3,$4,$5,$6,$7,$8::uuid)";command.Parameters.AddWithValue(Guid.NewGuid());command.Parameters.AddWithValue(receipt.Id);command.Parameters.AddWithValue(line.Description);command.Parameters.AddWithValue(line.Quantity);command.Parameters.AddWithValue(line.UnitPrice);command.Parameters.AddWithValue(line.Total);command.Parameters.AddWithValue(index++);command.Parameters.AddWithValue((object?)line.SaleLineId??DBNull.Value);command.ExecuteNonQuery();}
        index=0; foreach(PosReceiptTender tender in receipt.Tenders){using NpgsqlCommand command=connection.CreateCommand();command.Transaction=transaction;command.CommandText="insert into studio_pos_receipt_tenders(id,receipt_id,kind,amount,reference,sort_order) values ($1,$2,$3,$4,$5,$6)";command.Parameters.AddWithValue(Guid.NewGuid());command.Parameters.AddWithValue(receipt.Id);command.Parameters.AddWithValue(tender.Kind);command.Parameters.AddWithValue(tender.Amount);command.Parameters.AddWithValue((object?)tender.Reference??DBNull.Value);command.Parameters.AddWithValue(index++);command.ExecuteNonQuery();}
        transaction.Commit(); return GetBySale(sale.Id)!;
    }

    public PosReceiptDocument? GetBySale(Guid saleId)
    {
        using NpgsqlConnection connection=database.OpenConnection(); using NpgsqlCommand command=connection.CreateCommand(); command.CommandText="select id,sale_id,job_id,receipt_number,client_name,job_title,cashier_user_id,currency,total,created_at_utc from studio_pos_receipts where sale_id=$1";command.Parameters.AddWithValue(saleId);using NpgsqlDataReader reader=command.ExecuteReader();if(!reader.Read())return null;Guid receiptId=reader.GetGuid(0);PosReceiptDocument header=new(receiptId,reader.GetGuid(1),reader.IsDBNull(2)?null:reader.GetGuid(2),reader.GetString(3),reader.GetString(4),reader.GetString(5),reader.GetString(6),reader.GetString(7),[],[],reader.GetDecimal(8),reader.GetFieldValue<DateTimeOffset>(9));reader.Close();
        List<PosReceiptLine> lines=[];using(NpgsqlCommand q=connection.CreateCommand()){q.CommandText="select description,quantity,unit_price,total,source_sale_line_id from studio_pos_receipt_lines where receipt_id=$1 order by sort_order";q.Parameters.AddWithValue(receiptId);using NpgsqlDataReader r=q.ExecuteReader();while(r.Read())lines.Add(new PosReceiptLine(r.GetString(0),r.GetInt32(1),r.GetDecimal(2),r.GetDecimal(3),r.IsDBNull(4)?null:r.GetGuid(4)));}
        List<PosReceiptTender> tenders=[];using(NpgsqlCommand q=connection.CreateCommand()){q.CommandText="select kind,amount,reference from studio_pos_receipt_tenders where receipt_id=$1 order by sort_order";q.Parameters.AddWithValue(receiptId);using NpgsqlDataReader r=q.ExecuteReader();while(r.Read())tenders.Add(new PosReceiptTender(r.GetString(0),r.GetDecimal(1),r.IsDBNull(2)?null:r.GetString(2)));}
        using var price = new NpgsqlCommand("""
            select s.pricing_snapshot::text,s.settlement_summary::text,r.terminal_id,s.applies_to_balance,
                cash.amount_tendered,cash.change_due
            from studio_pos_sales s left join studio_register_sessions r on r.id=s.pricing_register_id
            left join lateral (
                select case when bool_and(e.amount_tendered is not null) then sum(e.amount_tendered) end amount_tendered,
                    case when bool_and(e.amount_tendered is not null) then sum(e.amount_tendered-e.amount) end change_due
                from studio_register_entries e join studio_pos_tenders t on t.id=e.id
                where t.sale_id=s.id and e.amount>0 and e.tender=0
            ) cash on true
            where s.id=$1
            """, connection);
        price.Parameters.AddWithValue(saleId);
        using var priced = price.ExecuteReader();
        if (!priced.Read()) return header with { Lines=lines,Tenders=tenders };
        var snapshot = priced.IsDBNull(0) ? null : JsonSerializer.Deserialize<PriceSnapshot>(priced.GetString(0), PricingConfigurationStore.Json);
        var settlement = priced.IsDBNull(1) ? null : JsonSerializer.Deserialize<JobPaymentSummary>(priced.GetString(1), PricingConfigurationStore.Json);
        var register = priced.IsDBNull(2) ? null : priced.GetString(2);
        return header with { Lines=lines,Tenders=tenders,Pricing=snapshot,Settlement=settlement,Register=register,HistoricalBalanceUnavailable=settlement is null && priced.GetBoolean(3),
            AmountTendered=priced.IsDBNull(4) ? null : priced.GetDecimal(4), ChangeDue=priced.IsDBNull(5) ? null : priced.GetDecimal(5) };
    }

    public Guid QueueEmail(PosReceiptDocument receipt, StudioJob job, string actor)
    {
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        using var contact = Production.CommercialTemplateStore.Command(c, tx, """
            select w.email_address,coalesce(nullif(cl.email,''),v.contact_address),
                case when cl.id is null then true else studio_crm_channel_allowed(cl.id,'Email') end
            from studio_conversations v join studio_workspaces w on w.id=v.workspace_id
            left join studio_clients cl on cl.id=$2::uuid where v.id=$1 and w.is_enabled
            """, job.ConversationId, job.ClientId);
        string from, destination;
        using (var row = contact.ExecuteReader())
        {
            if (!row.Read() || row.IsDBNull(0) || !System.Net.Mail.MailAddress.TryCreate(row.GetString(0), out _))
                throw new InvalidOperationException("Configure an outbound workspace email address.");
            if (row.IsDBNull(1) || !System.Net.Mail.MailAddress.TryCreate(row.GetString(1), out _))
                throw new ArgumentException("The customer needs a valid email address.");
            if (!row.GetBoolean(2)) throw new ArgumentException("Customer preferences block email.");
            from = row.GetString(0);
            destination = row.GetString(1);
        }
        using var locked = Production.CommercialTemplateStore.Command(c, tx, "select id from studio_pos_receipts where id=$1 for update", receipt.Id);
        if (locked.ExecuteScalar() is null) throw new KeyNotFoundException();
        string subject = $"Receipt {receipt.ReceiptNumber}";
        using var pending = Production.CommercialTemplateStore.Command(c, tx, """
            select id from studio_outbound_email where conversation_id=$1 and subject=$2 and to_address=$3
                and kind='PosReceipt' and status in ('Pending','Queued','Retry','Sending') order by created_at_utc desc limit 1
            """, job.ConversationId, subject, destination);
        if (pending.ExecuteScalar() is Guid existing) return existing;
        var id = Guid.NewGuid();
        Production.CommercialTemplateStore.Execute(c, tx, """
            insert into studio_outbound_email(id,conversation_id,from_address,to_address,subject,body,status,created_at_utc,kind,
                sent_by_user_name,sending_identity_type,delivery_channel,delivery_metadata)
            values($1,$2,$3,$4,$5,$6,'Pending',now(),'PosReceipt',$7,'Workspace','Email','{}'::jsonb)
            """, id, job.ConversationId, from, destination, subject, RenderText(receipt), actor);
        tx.Commit();
        return id;
    }

    public string RenderText(PosReceiptDocument receipt)
    {
        var output = new StringBuilder();
        output.AppendLine(customerName);
        output.AppendLine(receipt.ReceiptNumber);
        output.AppendLine(receipt.CreatedAtUtc.LocalDateTime.ToString("yyyy-MM-dd HH:mm"));
        output.AppendLine($"Client: {receipt.ClientName}");
        if (receipt.JobId.HasValue) output.AppendLine($"Job: {receipt.JobTitle}");
        foreach (var line in receipt.Lines)
        {
            var priced = receipt.Pricing?.Lines.SingleOrDefault(x => x.LineId == line.SaleLineId);
            output.AppendLine($"{line.Quantity} × {line.Description} at {priced?.UnitPrice ?? line.UnitPrice:N2}    {line.Total:N2}");
            if (priced is null) continue;
            foreach (var discount in priced.Discounts)
                output.AppendLine($"  {discount.Input.Description ?? "Discount"}: −{discount.Amount:N2}");
            output.AppendLine($"  Net {priced.Net:N2}   Tax {priced.Tax:N2}");
        }
        if (receipt.Settlement?.Reference is string reference) output.AppendLine($"Reference: {reference}");
        if ((receipt.Settlement?.Pricing ?? receipt.Pricing) is { } pricing)
        {
            output.AppendLine($"Original subtotal {pricing.Original:N2}  Discounts {pricing.Discount:N2}");
            output.AppendLine($"Taxable {pricing.TaxableNet:N2}   Non-taxable {pricing.NonTaxableNet:N2}");
            if (pricing.UnrecordedNet != 0) output.AppendLine($"Tax treatment unrecorded: {pricing.UnrecordedNet:N2}");
            foreach (var group in pricing.TaxBreakdown.Where(group => group.Tax.Treatment != TaxTreatment.Unrecorded))
            {
                var tax = group.Tax;
                if (tax.Treatment == TaxTreatment.Taxable)
                    output.AppendLine($"{tax.RateName ?? tax.CategoryName ?? "Tax"} ({tax.Rate:0.####}%, {(tax.Inclusive ? "inclusive" : "exclusive")}): {group.TaxAmount:N2}");
                else
                    output.AppendLine($"{tax.CategoryName ?? tax.Treatment.ToString()}: {group.Net:N2}");
            }
            output.AppendLine($"Net subtotal {pricing.Net:N2}");
            output.AppendLine($"Total tax {pricing.Tax:N2}");
        }
        else if (receipt.Settlement?.BookingTax is { } booking)
        {
            output.AppendLine($"Net subtotal {booking.NetMinor / 100m:N2}");
            output.AppendLine($"Total tax {booking.TaxMinor / 100m:N2}");
            output.AppendLine("Historical tax rates and categories are unavailable.");
        }
        else output.AppendLine("Historical tax details are unavailable.");
        if ((receipt.Settlement?.TotalCharges ?? receipt.Pricing?.Total) is decimal charges)
            output.AppendLine($"Total charges {charges:N2}");
        if (!receipt.HistoricalBalanceUnavailable) output.AppendLine($"Previously paid {receipt.Settlement?.Paid ?? 0:N2}");
        output.AppendLine($"PAYMENT {receipt.Total:N2} {receipt.Currency}");
        if (receipt.AmountTendered is decimal tendered && receipt.ChangeDue is decimal change)
            output.AppendLine($"Amount Tendered {tendered:N2} · Change Due {change:N2} {receipt.Currency}");
        foreach (var tender in receipt.Tenders)
            output.AppendLine($"{(tender.Kind == "Card" ? "Card · External terminal" : tender.Kind)}: {tender.Amount:N2}{(string.IsNullOrWhiteSpace(tender.Reference) ? "" : " / " + tender.Reference)}");
        output.AppendLine(receipt.Balance is decimal balance ? $"Remaining balance {balance:N2}" : "Remaining balance unavailable");
        if (receipt.Register is string register) output.AppendLine($"Register: {register}");
        output.AppendLine($"Cashier: {receipt.CashierUserId}");
        output.AppendLine("Thank you.");
        return output.ToString();
    }
}

public sealed record PosReceiptDocument(Guid Id,Guid SaleId,Guid? JobId,string ReceiptNumber,string ClientName,string JobTitle,string CashierUserId,string Currency,List<PosReceiptLine> Lines,List<PosReceiptTender> Tenders,decimal Total,DateTimeOffset CreatedAtUtc,PriceSnapshot? Pricing=null,JobPaymentSummary? Settlement=null,string? Register=null,bool HistoricalBalanceUnavailable=false,decimal? AmountTendered=null,decimal? ChangeDue=null)
{
    public decimal Paid => Tenders.Sum(t => t.Amount);
    public decimal? Balance => HistoricalBalanceUnavailable ? null : Settlement is null ? Math.Max(0, Total - Paid) :
        Settlement.Balance is decimal balance ? Math.Max(0, balance - Paid) : null;
}
public sealed record PosReceiptLine(string Description,int Quantity,decimal UnitPrice,decimal Total,Guid? SaleLineId=null);
public sealed record PosReceiptTender(string Kind,decimal Amount,string? Reference);
