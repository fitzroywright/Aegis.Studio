using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using Aegis.Studio.Web.Persistence;
using Common.Secrets;
using Microsoft.Extensions.Primitives;
using Npgsql;

namespace Aegis.Studio.Web.Bookings;

public sealed class BookingApiAuthenticator
{
    private readonly IConfiguration configuration;
    private readonly ISecretProvider secretProvider;
    private readonly StudioDatabase database;

    public BookingApiAuthenticator(
        IConfiguration configuration,
        ISecretProvider secretProvider,
        StudioDatabase database)
    {
        this.configuration = configuration;
        this.secretProvider = secretProvider;
        this.database = database;
    }

    public bool IsAuthorized(HttpContext context)
    {
        if (context.User.Identity?.IsAuthenticated == true)
        {
            return true;
        }

        if (!TryReadSingle(context, "X-Studio-Client", out string clientId) ||
            !TryReadSingle(context, "X-Studio-Timestamp", out string timestampText) ||
            !TryReadSingle(context, "X-Studio-Nonce", out string nonce) ||
            !TryReadSingle(context, "X-Studio-Signature", out string signature))
        {
            return false;
        }

        string secretName = SecretNameFor(clientId);
        string? secret = ResolveSecret(secretName);
        if (string.IsNullOrWhiteSpace(secret))
        {
            return false;
        }

        if (!long.TryParse(timestampText, NumberStyles.Integer, CultureInfo.InvariantCulture, out long unixSeconds))
        {
            return false;
        }

        DateTimeOffset timestamp = DateTimeOffset.FromUnixTimeSeconds(unixSeconds);
        if (Math.Abs((DateTimeOffset.UtcNow - timestamp).TotalMinutes) > 5)
        {
            return false;
        }

        string canonical = $"{context.Request.Method.ToUpperInvariant()}\n{context.Request.Path.Value}\n{timestampText}\n{nonce}";
        byte[] key = Encoding.UTF8.GetBytes(secret);
        byte[] expectedBytes = HMACSHA256.HashData(key, Encoding.UTF8.GetBytes(canonical));
        string expected = Convert.ToHexString(expectedBytes).ToLowerInvariant();
        byte[] suppliedBytes;
        byte[] comparisonBytes;
        try
        {
            suppliedBytes = Convert.FromHexString(signature);
            comparisonBytes = Convert.FromHexString(expected);
        }
        catch (FormatException)
        {
            return false;
        }

        if (suppliedBytes.Length != comparisonBytes.Length || !CryptographicOperations.FixedTimeEquals(suppliedBytes, comparisonBytes))
        {
            return false;
        }

        return TryConsumeNonce(database, clientId, nonce);
    }

    public BookingApiSecurityStatus GetStatus()
    {
        string[] clientIds = configuration
            .GetSection("BookingApi:Clients")
            .GetChildren()
            .Select(client => client.Key)
            .Where(clientId => !string.IsNullOrWhiteSpace(clientId))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToArray();

        int configuredClients = clientIds.Count(clientId => !string.IsNullOrWhiteSpace(ResolveSecret(SecretNameFor(clientId))));
        return new BookingApiSecurityStatus(configuredClients, configuredClients > 0, "HMAC-SHA256", 300);
    }

    private string? ResolveSecret(string name)
    {
        try
        {
            return secretProvider.GetAsync(name).GetAwaiter().GetResult();
        }
        catch
        {
            return null;
        }
    }

    private static string SecretNameFor(string clientId) => $"BookingApi:Clients:{clientId}:Secret";

    internal static bool TryConsumeNonce(StudioDatabase database, string clientId, string nonce)
    {
        if (string.IsNullOrWhiteSpace(nonce) || nonce.Length > 200)
        {
            return false;
        }

        using NpgsqlConnection connection = database.OpenConnection();
        using NpgsqlTransaction transaction = connection.BeginTransaction();
        using (NpgsqlCommand cleanup = connection.CreateCommand())
        {
            cleanup.Transaction = transaction;
            cleanup.CommandText = "delete from studio_booking_api_nonces where used_at_utc < now() - interval '10 minutes'";
            cleanup.ExecuteNonQuery();
        }
        using NpgsqlCommand command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = "insert into studio_booking_api_nonces(client_id,nonce,used_at_utc) values($1,$2,now()) on conflict do nothing";
        command.Parameters.AddWithValue(clientId);
        command.Parameters.AddWithValue(nonce);
        bool inserted = command.ExecuteNonQuery() == 1;
        transaction.Commit();
        return inserted;
    }

    private static bool TryReadSingle(HttpContext context, string name, out string value)
    {
        value = string.Empty;
        if (!context.Request.Headers.TryGetValue(name, out StringValues values) || values.Count != 1 || string.IsNullOrWhiteSpace(values[0]))
        {
            return false;
        }
        value = values[0]!.Trim();
        return true;
    }
}

public sealed record BookingApiSecurityStatus(int ConfiguredClients,bool IsReady,string Scheme,int ReplayWindowSeconds);
