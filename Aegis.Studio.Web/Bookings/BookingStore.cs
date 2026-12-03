using Aegis.Pos.Core;
using Aegis.Studio.Web.Pos;
using static Aegis.Studio.Web.Production.CommercialTemplateStore;
using Aegis.Studio.Domain.Bookings;
using Aegis.Studio.Web.Finance;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Scheduling;
using Npgsql;

namespace Aegis.Studio.Web.Bookings;

public sealed class BookingStore
{
    private readonly StudioDatabase database;
    private readonly ScheduleStore schedule;

    public BookingStore(StudioDatabase database, ScheduleStore schedule)
    {
        this.database = database;
        this.schedule = schedule;
    }

    public IReadOnlyList<Booking> GetAll()
    {
        using NpgsqlConnection connection = database.OpenConnection();
        using NpgsqlCommand command = connection.CreateCommand();
        command.CommandText = "select id, job_id, workspace_id, client_name, client_email, client_phone, session_type, starts_at_utc, ends_at_utc, location, notes, source, status, external_booking_id, created_at_utc from studio_bookings order by starts_at_utc";
        using NpgsqlDataReader reader = command.ExecuteReader();
        List<Booking> values = [];
        while (reader.Read()) values.Add(ReadBooking(reader));
        return values;
    }

    public Booking? Get(Guid id)
    {
        using NpgsqlConnection connection = database.OpenConnection();
        using NpgsqlCommand command = connection.CreateCommand();
        command.CommandText = "select id, job_id, workspace_id, client_name, client_email, client_phone, session_type, starts_at_utc, ends_at_utc, location, notes, source, status, external_booking_id, created_at_utc from studio_bookings where id=$1";
        command.Parameters.AddWithValue(id);
        using NpgsqlDataReader reader = command.ExecuteReader();
        return reader.Read() ? ReadBooking(reader) : null;
    }

    public Booking Create(CreateBookingIntakeRequest request, StudioStore store)
    {
        if (!string.IsNullOrWhiteSpace(request.ExternalBookingId))
        {
            Booking? existing = FindByExternalId(request.ExternalBookingId.Trim());
            if (existing is not null) return existing;
        }

        StudioJob job = store.CreateBookingJob(request);
        Booking booking = new(Guid.NewGuid())
        {
            JobId = job.Id,
            WorkspaceId = job.WorkspaceId,
            ClientName = request.ClientName.Trim(),
            ClientEmail = request.ClientEmail.Trim(),
            ClientPhone = request.ClientPhone?.Trim(),
            SessionType = request.SessionType.Trim(),
            StartsAt = request.StartsAt.ToUniversalTime(),
            EndsAt = request.EndsAt.ToUniversalTime(),
            Location = request.Location?.Trim(),
            Notes = request.Notes?.Trim(),
            Source = ParseSource(request.Source),
            Status = BookingStatus.Requested,
            ExternalBookingId = request.ExternalBookingId?.Trim(),
            CreatedAt = DateTimeOffset.UtcNow
        };

        using NpgsqlConnection connection = database.OpenConnection();
        using NpgsqlCommand command = connection.CreateCommand();
        command.CommandText = """
            insert into studio_bookings(id, job_id, workspace_id, client_name, client_email, client_phone, session_type, starts_at_utc, ends_at_utc, location, notes, source, status, external_booking_id, created_at_utc)
            values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
            """;
        command.Parameters.AddWithValue(booking.Id); command.Parameters.AddWithValue(booking.JobId); command.Parameters.AddWithValue(booking.WorkspaceId); command.Parameters.AddWithValue(booking.ClientName); command.Parameters.AddWithValue(booking.ClientEmail); command.Parameters.AddWithValue((object?)booking.ClientPhone ?? DBNull.Value); command.Parameters.AddWithValue(booking.SessionType); command.Parameters.AddWithValue(booking.StartsAt); command.Parameters.AddWithValue(booking.EndsAt); command.Parameters.AddWithValue((object?)booking.Location ?? DBNull.Value); command.Parameters.AddWithValue((object?)booking.Notes ?? DBNull.Value); command.Parameters.AddWithValue((int)booking.Source); command.Parameters.AddWithValue((int)booking.Status); command.Parameters.AddWithValue((object?)booking.ExternalBookingId ?? DBNull.Value); command.Parameters.AddWithValue(booking.CreatedAt);
        command.ExecuteNonQuery();

        schedule.Create(new ScheduleEntryRequest(booking.JobId, booking.Id, $"{booking.SessionType} - {booking.ClientName}", booking.StartsAt, booking.EndsAt, booking.Location, "Requested", booking.Notes, [], false));
        return booking;
    }

    public Booking UpdateStatus(Guid id, BookingStatus status)
    {
        if (Get(id) is null) throw new KeyNotFoundException("Booking was not found.");
        using NpgsqlConnection connection = database.OpenConnection();
        using NpgsqlTransaction transaction = connection.BeginTransaction();
        using (NpgsqlCommand command = connection.CreateCommand())
        {
            command.Transaction = transaction;
            command.CommandText = "update studio_bookings set status=$2 where id=$1";
            command.Parameters.AddWithValue(id); command.Parameters.AddWithValue((int)status); command.ExecuteNonQuery();
        }
        using (NpgsqlCommand command = connection.CreateCommand())
        {
            command.Transaction = transaction;
            command.CommandText = "update studio_schedule_entries set status=$2 where booking_id=$1";
            command.Parameters.AddWithValue(id); command.Parameters.AddWithValue(status.ToString()); command.ExecuteNonQuery();
        }
        transaction.Commit();
        return Get(id)!;
    }

    public ExternalPaymentConfirmation RecordPayment(Guid bookingId, RecordPaymentConfirmationRequest request)
        => RecordPayment(bookingId, request, out _);

    internal ExternalPaymentConfirmation RecordPayment(Guid bookingId, RecordPaymentConfirmationRequest request, out bool posted)
    {
        posted = false;
        AccountingStore.ValidateAmount(request.Amount);
        var provider = AccountingStore.RequiredText(request.Provider, "Provider", 100);
        var reference = AccountingStore.RequiredText(request.Reference, "Reference", 200);
        if (request.Amount == 0 || !string.Equals(request.Currency?.Trim(), "JMD", StringComparison.OrdinalIgnoreCase) ||
            AccountingStore.Same(provider, "Cash"))
            throw new ArgumentException("Use a positive JMD amount and an electronic payment provider.");
        var booking = Get(bookingId) ?? throw new KeyNotFoundException("Booking was not found.");
        using var c = database.OpenConnection();
        using var tx = c.BeginTransaction();
        AccountingStore.LockRegister(c, tx);
        using (var check = Command(c, tx, """
            select id,booking_id,amount,currency,reference,provider,source,confirmed_at_utc,received_at_utc
            from studio_booking_payments where lower(reference)=lower($1) limit 1
            """, reference))
        using (var r = check.ExecuteReader())
        {
            if (r.Read())
            {
                var prior = ReadPayment(r);
                if (prior.BookingId != bookingId || prior.Amount != request.Amount || prior.Currency != "JMD" ||
                    !AccountingStore.Same(prior.Provider, provider))
                    throw new InvalidOperationException("This payment reference was already used with different details.");
                return prior;
            }
        }

        using var job = Command(c, tx, "select status from studio_jobs where id=$1 for update", booking.JobId);
        if (job.ExecuteScalar() is not string status || status is "Cancelled" or "Archived")
            throw new InvalidOperationException("This job is no longer eligible for payment.");
        if (request.Amount > FinanceReleaseStore.Balance(c, tx, booking.JobId))
            throw new InvalidOperationException("The confirmation exceeds the remaining recorded booking balance.");

        var payment = new ExternalPaymentConfirmation(Guid.NewGuid())
        {
            BookingId = bookingId, Amount = request.Amount, Currency = "JMD", Reference = reference, Provider = provider,
            Source = request.Source?.Trim() ?? "ExternalSite", ConfirmedAt = request.ConfirmedAt.ToUniversalTime(),
            ReceivedAt = DateTimeOffset.UtcNow
        };
        Execute(c, tx, """
            insert into studio_booking_payments(id,booking_id,amount,currency,reference,provider,source,confirmed_at_utc,received_at_utc)
            values($1,$2,$3,$4,$5,$6,$7,$8,$9)
            """, payment.Id, bookingId, payment.Amount, payment.Currency, reference, provider, payment.Source,
            payment.ConfirmedAt, payment.ReceivedAt);
        const string actor = "Website payment confirmation";
        var note = $"{payment.Source} / {provider} / {reference}";
        Execute(c, tx, """
            insert into studio_financial_events(id,job_id,kind,amount,note,recorded_by,created_at_utc)
            values($1,$2,'PaymentConfirmation',$3,$4,$5,clock_timestamp())
            """, payment.Id, booking.JobId, payment.Amount, note, actor);
        AccountingStore.PostEntry(c, tx, payment.Id, null, payment.Id, booking.JobId, "Settlement",
            AccountingStore.ExternalTender(provider), payment.Amount, actor, note, reference);
        tx.Commit();
        posted = true;
        return payment;
    }
    public IReadOnlyList<ExternalPaymentConfirmation> GetPayments(Guid bookingId)
    {
        using NpgsqlConnection connection = database.OpenConnection(); using NpgsqlCommand command = connection.CreateCommand(); command.CommandText = "select id, booking_id, amount, currency, reference, provider, source, confirmed_at_utc, received_at_utc from studio_booking_payments where booking_id=$1 order by confirmed_at_utc"; command.Parameters.AddWithValue(bookingId); using NpgsqlDataReader reader = command.ExecuteReader(); List<ExternalPaymentConfirmation> values = []; while (reader.Read()) values.Add(ReadPayment(reader)); return values;
    }

    private Booking? FindByExternalId(string externalId)
    {
        using NpgsqlConnection connection = database.OpenConnection(); using NpgsqlCommand command = connection.CreateCommand(); command.CommandText = "select id, job_id, workspace_id, client_name, client_email, client_phone, session_type, starts_at_utc, ends_at_utc, location, notes, source, status, external_booking_id, created_at_utc from studio_bookings where external_booking_id=$1 limit 1"; command.Parameters.AddWithValue(externalId); using NpgsqlDataReader reader = command.ExecuteReader(); return reader.Read() ? ReadBooking(reader) : null;
    }

    private static Booking ReadBooking(NpgsqlDataReader reader) => new(reader.GetGuid(0)) { JobId = reader.GetGuid(1), WorkspaceId = reader.GetGuid(2), ClientName = reader.GetString(3), ClientEmail = reader.GetString(4), ClientPhone = reader.IsDBNull(5) ? null : reader.GetString(5), SessionType = reader.GetString(6), StartsAt = reader.GetFieldValue<DateTimeOffset>(7), EndsAt = reader.GetFieldValue<DateTimeOffset>(8), Location = reader.IsDBNull(9) ? null : reader.GetString(9), Notes = reader.IsDBNull(10) ? null : reader.GetString(10), Source = Enum.IsDefined(typeof(BookingSource),reader.GetInt32(11)) ? (BookingSource)reader.GetInt32(11) : BookingSource.Unknown, Status = (BookingStatus)reader.GetInt32(12), ExternalBookingId = reader.IsDBNull(13) ? null : reader.GetString(13), CreatedAt = reader.GetFieldValue<DateTimeOffset>(14) };
    private static ExternalPaymentConfirmation ReadPayment(NpgsqlDataReader reader) => new(reader.GetGuid(0)) { BookingId = reader.GetGuid(1), Amount = reader.GetDecimal(2), Currency = reader.GetString(3), Reference = reader.GetString(4), Provider = reader.GetString(5), Source = reader.GetString(6), ConfirmedAt = reader.GetFieldValue<DateTimeOffset>(7), ReceivedAt = reader.GetFieldValue<DateTimeOffset>(8) };
    private static BookingSource ParseSource(string? source) => BookingSources.Parse(source);
}

public sealed record CreateBookingIntakeRequest(Guid? WorkspaceId, string? Destination, string ClientName, string ClientEmail, string? ClientPhone, string SessionType, DateTimeOffset StartsAt, DateTimeOffset EndsAt, string? Location, string? Notes, string? Source, string? ExternalBookingId);
public sealed record UpdateBookingStatusRequest(BookingStatus Status);
public sealed record RecordPaymentConfirmationRequest(decimal Amount, string Currency, string Reference, string Provider, string? Source, DateTimeOffset ConfirmedAt);
