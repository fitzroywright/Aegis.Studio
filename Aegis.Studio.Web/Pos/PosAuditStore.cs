using Aegis.Studio.Web.Persistence;
using Npgsql;
using static Aegis.Studio.Web.Production.CommercialTemplateStore;

namespace Aegis.Studio.Web.Pos;

public sealed class PosAuditStore
{
    private readonly StudioDatabase database;

    public PosAuditStore(StudioDatabase database)
    {
        this.database = database;
    }

    public void Record(string action, Guid saleId, Guid? jobId, string userId, decimal amount, string? detail = null)
    {
        using var connection = database.OpenConnection();
        Record(connection, null, action, saleId, jobId, userId, amount, detail);
    }

    internal static void Record(NpgsqlConnection c, NpgsqlTransaction? tx, string action, Guid saleId,
        Guid? jobId, string userId, decimal amount, string? detail) =>
        Execute(c, tx, """
            insert into studio_pos_audit(id,action,sale_id,job_id,user_id,amount,detail,created_at_utc)
            values($1,$2,$3,$4,$5,$6,$7,clock_timestamp())
            """, Guid.NewGuid(), action, saleId, jobId, userId, amount, detail);

    public IReadOnlyList<PosAuditEntry> GetRecent(int count = 100)
    {
        using NpgsqlConnection connection = database.OpenConnection();
        using NpgsqlCommand command = connection.CreateCommand();
        command.CommandText = "select id,action,sale_id,job_id,user_id,amount,detail,created_at_utc from studio_pos_audit order by created_at_utc desc limit $1";
        command.Parameters.AddWithValue(Math.Clamp(count,1,500));
        using NpgsqlDataReader reader = command.ExecuteReader();
        List<PosAuditEntry> values=[];
        while(reader.Read()) values.Add(new PosAuditEntry(reader.GetGuid(0),reader.GetString(1),reader.GetGuid(2),reader.IsDBNull(3)?null:reader.GetGuid(3),reader.GetString(4),reader.GetDecimal(5),reader.IsDBNull(6)?null:reader.GetString(6),reader.GetFieldValue<DateTimeOffset>(7)));
        return values;
    }
}

public sealed record PosAuditEntry(Guid Id,string Action,Guid SaleId,Guid? JobId,string UserId,decimal Amount,string? Detail,DateTimeOffset CreatedAtUtc);
