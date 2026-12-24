using System.Security.Cryptography;
using System.Text.Json;
using Aegis.Studio.Web.Persistence;
using Microsoft.AspNetCore.Authorization;
using Npgsql;
using static Aegis.Studio.Web.Messaging.StudioUnifiedMessaging;

namespace Aegis.Studio.Web.Messaging.WhatsApp;

internal static class StudioWhatsAppSimulator
{
    private const string Participant = "+15005550006";
    private const int MaximumFixtureBytes = 2 * 1024 * 1024;
    internal static readonly StudioWhatsAppOptions Sender = new()
    {
        IsSimulation = true, PhoneNumberId = "0", MessagingAccountId = "0", DisplayName = "Simulator",
        AllowedParticipants = [Participant], Templates = [new("studio_demo_confirmation", "en_US")]
    };

    internal static void Map(WebApplication app)
    {
        var endpoints = app.MapGroup("/api/admin/whatsapp/simulator")
            .RequireAuthorization(new AuthorizeAttribute { Roles = "Administrator" });
        endpoints.MapGet("", (StudioWhatsAppSettings settings, StudioWhatsAppBudget budget) =>
            settings.Simulator is null ? Results.NotFound() : Results.Ok(budget.Summary()));
        endpoints.MapPost("", RunAsync).DisableAntiforgery();
    }

    private static async Task<IResult> RunAsync(HttpRequest request, StudioWhatsAppSettings settings,
        StudioWhatsAppInbound inbound, StudioWhatsAppBudget budget, StudioDatabase database, IConfiguration configuration,
        CancellationToken token)
    {
        if (settings.Simulator is null) return Results.NotFound();
        if (!request.HasFormContentType) return Results.BadRequest(new { error = "Provide a simulation scenario." });
        if (request.ContentLength is null || request.ContentLength > MaximumFixtureBytes + 65536)
            return Results.StatusCode(413);
        var form = await request.ReadFormAsync(token);
        string scenario = form["scenario"].ToString();
        if (scenario is "expire" or "exhaust" or "reset-budget")
        {
            using var c = database.OpenConnection();
            using var tx = c.BeginTransaction();
            if (scenario == "expire")
            {
                using var expire = new NpgsqlCommand("""
                    update studio_whatsapp_contacts set last_inbound_at=now()-interval '25 hours' where provider_scope=$1
                    """, c, tx);
                Add(expire, Sender.Scope);
                expire.ExecuteNonQuery();
            }
            else
            {
                var date = TimeZoneInfo.ConvertTime(DateTimeOffset.UtcNow, TimeZoneInfo.FindSystemTimeZoneById(
                    configuration["Messaging:WhatsApp:Budget:AccountTimeZone"] ?? "UTC")).Date;
                var month = new DateOnly(date.Year,date.Month,1);
                LockRequest(c, tx, $"whatsapp-budget:{month:yyyy-MM}");
                if (scenario == "reset-budget")
                {
                    using var reset = new NpgsqlCommand("""
                        delete from studio_whatsapp_spending where provider_scope=$1 and month=$2 and state='Simulated'
                        """, c, tx);
                    Add(reset, Sender.Scope, month);
                    reset.ExecuteNonQuery();
                }
                else
                {
                    using var exhaust = new NpgsqlCommand("""
                        insert into studio_whatsapp_spending(delivery_id,provider_scope,month,category,estimated_usd,reserved_usd,state)
                        values($1,$2,$3,'service',$4,$4,'Simulated')
                        """, c, tx);
                    Add(exhaust, Guid.NewGuid(), Sender.Scope, month, Math.Max(0, configuration.GetValue("Messaging:WhatsApp:Budget:SimulationLimitUsd", 1m)));
                    exhaust.ExecuteNonQuery();
                }
            }
            tx.Commit();
            return Results.Ok(budget.Summary());
        }

        string timestamp = DateTimeOffset.UtcNow.ToUnixTimeSeconds().ToString(System.Globalization.CultureInfo.InvariantCulture);
        if (scenario is "failure" or "out-of-order")
        {
            using var c = database.OpenConnection();
            using var dispatch = new NpgsqlCommand("""
                select provider_message_id from studio_whatsapp_dispatch
                where provider_scope=$1 and provider_message_id is not null order by status_at desc limit 1
                """, c);
            Add(dispatch, Sender.Scope);
            if (dispatch.ExecuteScalar() is not string id) return Results.BadRequest(new { error = "Reply to a simulated enquiry first." });
            var states = scenario == "failure" ? new[] { "failed" } : new[] { "read", "delivered", "sent" };
            foreach (string state in states)
                await inbound.EnqueueAsync([new(Sender.Scope, $"status:{id}:{state}:{Guid.NewGuid():N}", "status",
                    Participant, JsonSerializer.SerializeToElement(new { id, status = state, timestamp }))], token);
            return Results.Ok(new { status = "Queued" });
        }
        if (scenario is not ("text" or "reply" or "media" or "duplicate"))
            return Results.BadRequest(new { error = "Choose a supported simulation scenario." });

        string idempotency = Guid.NewGuid().ToString("N");
        var message = new Dictionary<string, object?>
        {
            ["id"] = "wamid.simulated." + idempotency, ["from"] = Participant[1..], ["timestamp"] = timestamp
        };
        byte[]? bytes = null;
        if (scenario == "media")
        {
            var file = form.Files.Count == 1 ? form.Files[0] : null;
            if (file is null || file.Length is <= 0 or > MaximumFixtureBytes ||
                StudioWhatsAppMedia.Describe(file.ContentType) is not { } format)
                return Results.BadRequest(new { error = "Choose a supported sample attachment up to 2 MB." });
            bytes = new byte[checked((int)file.Length)];
            await using var stream = file.OpenReadStream();
            await stream.ReadExactlyAsync(bytes, token);
            if (!StudioWhatsAppMedia.Matches(bytes, format.Mime))
                return Results.BadRequest(new { error = "The file format does not match the attachment type." });
            message["type"] = format.Type;
            message[format.Type] = new { id = "1", filename = StudioWhatsAppMedia.SafeName(file.FileName, format.Extension, format.Type),
                mime_type = format.Mime, sha256 = Convert.ToBase64String(SHA256.HashData(bytes)),
                voice = format.Mime == "audio/ogg" && form["voice"] == "true" };
        }
        else
        {
            string body = form["body"].ToString().Trim();
            if (body.Length is 0 or > 4096) return Results.BadRequest(new { error = "Enter a sample message up to 4096 characters." });
            message["type"] = "text";
            message["text"] = new { body };
            if (scenario == "reply")
            {
                using var c = database.OpenConnection();
                using var cmd = new NpgsqlCommand("""
                    select provider_message_id from studio_whatsapp_dispatch where provider_scope=$1
                    and provider_message_id is not null order by status_at desc limit 1
                    """, c);
                Add(cmd, Sender.Scope);
                if (cmd.ExecuteScalar() is not string reply) return Results.BadRequest(new { error = "Reply to a simulated enquiry first." });
                message["context"] = new { id = reply };
            }
        }

        var item = new WhatsAppEvent(Sender.Scope, "message:" + message["id"], "message", Participant,
            JsonSerializer.SerializeToElement(new
            {
                message, contact = new { wa_id = Participant[1..], profile = new { name = "Simulated customer" } },
                simulationMedia = bytes is null ? null : Convert.ToBase64String(bytes)
            }));
        await inbound.EnqueueAsync([item], token);
        if (scenario == "duplicate") await inbound.EnqueueAsync([item], token);
        return Results.Ok(new { status = "Queued" });
    }
}
