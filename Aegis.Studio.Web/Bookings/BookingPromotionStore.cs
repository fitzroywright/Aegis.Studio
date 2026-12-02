using System.Text.RegularExpressions;
using Npgsql;

namespace Aegis.Studio.Web.Bookings;

public sealed partial class StudioPublicBookingCatalogStore
{
    private static void EnsurePromotionSchema(NpgsqlConnection connection)
    {
        using var migration = new NpgsqlCommand("""
            alter table studio_public_booking_catalog_state
                add column if not exists synchronized_revision bigint,
                add column if not exists synchronized_at timestamptz,
                add column if not exists failed_revision bigint,
                add column if not exists synchronization_source text;
            create table if not exists studio_booking_promotion_media (
                id uuid not null, version uuid not null, session_id text not null,
                content_type text not null, content bytea not null, thumbnail bytea,
                staged_at timestamptz not null default now(), primary key(id,version)
            );
            alter table studio_booking_promotion_media
                add column if not exists staged_on_site_at timestamptz,
                add column if not exists staged_on_site_source text;
            """, connection);
        migration.ExecuteNonQuery();
    }

    internal BookingPromotionAsset StageMedia(string sessionId, Guid? replace, BookingPromotionMedia media)
    {
        if (!Regex.IsMatch(sessionId, @"\A[A-Za-z0-9._-]{1,100}\z"))
            throw new ArgumentException("A valid session ID is required.");
        using var connection = database.OpenConnection();
        using var transaction = connection.BeginTransaction();
        LockRevision(connection, transaction);
        if (replace is Guid id)
        {
            using var check = new NpgsqlCommand("""
                select 1 from studio_booking_promotion_media
                where session_id=$1 and id=$2 and (content_type like 'audio/%')=$3
                limit 1
                """, connection, transaction);
            check.Parameters.AddWithValue(sessionId);
            check.Parameters.AddWithValue(id);
            check.Parameters.AddWithValue(media.ContentType.StartsWith("audio/"));
            if (check.ExecuteScalar() is null)
                throw new ArgumentException("The original advertising asset could not be found for this session.");
        }
        var asset = new BookingPromotionAsset(replace ?? Guid.NewGuid(), Guid.NewGuid());
        using var insert = new NpgsqlCommand("""
            insert into studio_booking_promotion_media(id,version,session_id,content_type,content,thumbnail)
            values($1,$2,$3,$4,$5,$6)
            """, connection, transaction);
        insert.Parameters.AddWithValue(asset.Id);
        insert.Parameters.AddWithValue(asset.Version);
        insert.Parameters.AddWithValue(sessionId);
        insert.Parameters.AddWithValue(media.ContentType);
        insert.Parameters.AddWithValue(media.Bytes);
        insert.Parameters.Add(new NpgsqlParameter { NpgsqlDbType = NpgsqlTypes.NpgsqlDbType.Bytea, Value = (object?)media.Thumbnail ?? DBNull.Value });
        insert.ExecuteNonQuery();
        transaction.Commit();
        return asset;
    }

    private static long LockRevision(NpgsqlConnection connection, NpgsqlTransaction transaction)
    {
        using var guard = new NpgsqlCommand("select revision from studio_public_booking_catalog_state where id=1 for update", connection, transaction);
        return (long)guard.ExecuteScalar()!;
    }

    internal BookingPromotionMedia? GetMedia(string sessionId, Guid id, Guid version)
    {
        using var connection = database.OpenConnection();
        using var select = new NpgsqlCommand("""
            select content_type,content,thumbnail from studio_booking_promotion_media
            where session_id=$1 and id=$2 and version=$3
            """, connection);
        select.Parameters.AddWithValue(sessionId);
        select.Parameters.AddWithValue(id);
        select.Parameters.AddWithValue(version);
        using var reader = select.ExecuteReader();
        return reader.Read() ? new(reader.GetString(0), reader.GetFieldValue<byte[]>(1),
            reader.IsDBNull(2) ? null : reader.GetFieldValue<byte[]>(2)) : null;
    }

    internal bool IsRecentlyStagedOnSite(BookingPromotionAsset asset, string source)
    {
        using var connection = database.OpenConnection();
        using var check = new NpgsqlCommand("""
            select 1 from studio_booking_promotion_media
            where id=$1 and version=$2 and staged_on_site_source=$3
              and staged_on_site_at > now() - interval '12 hours'
            """, connection);
        check.Parameters.AddWithValue(asset.Id);
        check.Parameters.AddWithValue(asset.Version);
        check.Parameters.AddWithValue(source);
        return check.ExecuteScalar() is not null;
    }

    internal void RecordStagedOnSite(BookingPromotionAsset asset, string source)
    {
        using var connection = database.OpenConnection();
        using var update = new NpgsqlCommand("""
            update studio_booking_promotion_media set staged_on_site_at=now(),staged_on_site_source=$3
            where id=$1 and version=$2
            """, connection);
        update.Parameters.AddWithValue(asset.Id);
        update.Parameters.AddWithValue(asset.Version);
        update.Parameters.AddWithValue(source);
        update.ExecuteNonQuery();
    }

    internal void ClearStagingReceipts(string source)
    {
        using var connection = database.OpenConnection();
        using var update = new NpgsqlCommand("""
            update studio_booking_promotion_media set staged_on_site_at=null,staged_on_site_source=null
            where staged_on_site_source=$1
            """, connection);
        update.Parameters.AddWithValue(source);
        update.ExecuteNonQuery();
    }

    private static void ValidateMedia(NpgsqlConnection connection, NpgsqlTransaction transaction, PublicBookingSessionType session)
    {
        if (session.Promotion is null) return;
        using var select = new NpgsqlCommand("""
            select content_type from studio_booking_promotion_media
            where session_id=$1 and id=$2 and version=$3
            """, connection, transaction);
        select.Parameters.AddWithValue(session.Id);
        select.Parameters.AddWithValue(Guid.Empty);
        select.Parameters.AddWithValue(Guid.Empty);
        foreach (var (asset, audio) in session.Promotion.Assets())
        {
            select.Parameters[1].Value = asset.Id;
            select.Parameters[2].Value = asset.Version;
            if (select.ExecuteScalar() is not string type || audio != type.StartsWith("audio/"))
                throw new ArgumentException("Upload valid media to this session before saving the advertisement.");
        }
    }

    internal void PruneStagedMedia()
    {
        using var connection = database.OpenConnection();
        using var transaction = connection.BeginTransaction();
        LockRevision(connection, transaction);
        using var delete = new NpgsqlCommand("""
            delete from studio_booking_promotion_media m
            where m.staged_at < now() - interval '1 day'
              and not exists (
                select 1 from studio_public_booking_session_types s
                cross join lateral jsonb_array_elements(
                    jsonb_build_array(s.payload #> '{promotion,image}',s.payload #> '{promotion,audio}') ||
                    case when jsonb_typeof(s.payload #> '{promotion,samples}') = 'array'
                         then s.payload #> '{promotion,samples}' else '[]'::jsonb end
                ) asset
                where s.id=m.session_id and asset->>'id'=m.id::text and asset->>'version'=m.version::text
              )
            """, connection, transaction);
        delete.ExecuteNonQuery();
        transaction.Commit();
    }

    internal object GetCatalogSynchronization(string? source, bool enabled)
    {
        using var connection = database.OpenConnection();
        using var query = new NpgsqlCommand("""
            select revision,synchronized_revision,synchronized_at,failed_revision,synchronization_source
            from studio_public_booking_catalog_state where id=1
            """, connection);
        using var reader = query.ExecuteReader();
        reader.Read();
        var revision = reader.GetInt64(0);
        bool sameSite = !reader.IsDBNull(4) && reader.GetString(4) == source;
        return new
        {
            revision,
            status = !enabled ? "Disabled" : sameSite && !reader.IsDBNull(3) && reader.GetInt64(3) == revision ? "Retrying" :
                sameSite && !reader.IsDBNull(1) && reader.GetInt64(1) == revision ? "Synchronized" : "Pending",
            synchronizedAt = sameSite && !reader.IsDBNull(2) ? reader.GetFieldValue<DateTimeOffset>(2) : (DateTimeOffset?)null
        };
    }

    internal void RecordCatalogSynchronization(long revision, string? source, bool success)
    {
        using var connection = database.OpenConnection();
        using var update = new NpgsqlCommand(success ? """
            update studio_public_booking_catalog_state
            set synchronized_revision=$1,synchronized_at=now(),failed_revision=null,synchronization_source=$2
            where id=1 and revision=$1
            """ : """
            update studio_public_booking_catalog_state set failed_revision=$1,synchronization_source=$2,
                synchronized_revision=case when synchronization_source=$2 then synchronized_revision end,
                synchronized_at=case when synchronization_source=$2 then synchronized_at end
            where id=1 and revision=$1
            """, connection);
        update.Parameters.AddWithValue(revision);
        update.Parameters.AddWithValue(source ?? "");
        update.ExecuteNonQuery();
    }
}

internal sealed class BookingPromotionCleanup(StudioPublicBookingCatalogStore store, ILogger<BookingPromotionCleanup> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromHours(1));
        do
        {
            try { store.PruneStagedMedia(); }
            catch (NpgsqlException ex) { logger.LogWarning(ex, "Booking promotion media cleanup will retry."); }
        }
        while (await timer.WaitForNextTickAsync(stoppingToken));
    }
}
