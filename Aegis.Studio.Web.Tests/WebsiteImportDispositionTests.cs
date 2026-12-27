using System.Net;
using System.Net.Http.Json;
using System.Security.Claims;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.DependencyInjection;
using System.Text.Json;
using Aegis.Studio.Web.Intake;
using Aegis.Studio.Web.Operations;

using Aegis.Studio.Web.Workflow;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Npgsql;
using Xunit;

namespace Aegis.Studio.Web.Tests;

public sealed class WebsiteImportDispositionTests
{
    private const string Origin = "https://public.example.test";

    [StudioPostgresFact]
    public void PermanentRejectionPreservesAuditAndSuppressesRetriesAndLaterRevisions()
    {
        using var context = Prepare();
        var id = Guid.NewGuid();
        var imported = Guid.NewGuid();
        using var statement = new NpgsqlCommand("""
            insert into studio_website_imports(source,external_id,revision,conversation_id,payload)
            select $1,$2,1,conversation_id,'{}' from studio_jobs where id=$3
            """, context.Connection);
        statement.Parameters.AddWithValue(Origin);
        statement.Parameters.AddWithValue(imported);
        statement.Parameters.AddWithValue(context.Job);
        statement.ExecuteNonQuery();
        WebsiteImportDisposition.RecordFailure(context.Connection, Origin, id, 1, "FixtureFailure", """{"kind":"Booking"}""");

        Assert.Equal(204, Status(WebsiteImportDisposition.Reject(context.Database, Origin, id, "admin", "Historical fixture")));
        Assert.Equal(204, Status(WebsiteImportDisposition.Reject(context.Database, Origin, id, "other-admin", "Duplicate submission")));
        Assert.Equal(409, Status(WebsiteImportDisposition.Reject(context.Database, Origin, imported, "admin", "Already imported")));
        IntakeSchema.Ensure(context.Database);
        using var restarted = context.Database.OpenConnection();
        var importer = new WebsiteIntakeStore(context.Database, new WorkspaceStore(context.Database), new ConfigurationBuilder().Build());
        foreach (var revision in new[] { 1, 2 })
        {
            var payload = JsonSerializer.SerializeToElement(new { id, revision, intakeReference = "2026-BK-123456", kind = "Booking" });
            Assert.Throws<WebsiteImportRejectedException>(() => importer.Import(Origin, payload));
            WebsiteImportDisposition.RecordFailure(restarted, Origin, id, revision, "FixtureFailure", """{"kind":"Booking"}""");
        }
        Assert.False(WebsiteImportDisposition.Exists(restarted, null, "https://another.example.test", id));
        using var verify = new NpgsqlCommand("""
            select actor,reason,observed_revision,
                  (select count(*) from studio_website_import_errors),
                  (select count(*) from studio_website_imports),
                  (select count(*) from studio_jobs),
                  (select count(*) from studio_conversations)
            from studio_website_import_rejections
            """, restarted);
        using var result = verify.ExecuteReader();
        Assert.True(result.Read());
        Assert.Equal("admin", result.GetString(0));
        Assert.Equal("Historical fixture", result.GetString(1));
        Assert.Equal(1L, result.GetInt64(2));
        Assert.Equal(0L, result.GetInt64(3));
        Assert.Equal(1L, result.GetInt64(4));
        Assert.Equal(1L, result.GetInt64(5));
        Assert.Equal(1L, result.GetInt64(6));
        Assert.False(result.Read());
    }

    [StudioPostgresFact]
    public async Task RejectionWaitsForAnImportCommitUnderTheSameEventLock()
    {
        using var context = Prepare();
        var id = Guid.NewGuid();
        WebsiteImportDisposition.RecordFailure(context.Connection, Origin, id, 1, "FixtureFailure", """{"kind":"Booking"}""");
        using var transaction = context.Connection.BeginTransaction();
        WebsiteImportDisposition.Lock(context.Connection, transaction, Origin, id);
        var rejection = Task.Run(() => WebsiteImportDisposition.Reject(context.Database, Origin, id, "admin", "Competing action"));
        using var commitImport = new NpgsqlCommand("""
            insert into studio_website_imports(source,external_id,revision,conversation_id,payload)
            select $1,$2,1,conversation_id,'{}' from studio_jobs where id=$3
            """, context.Connection, transaction);
        commitImport.Parameters.AddWithValue(Origin);
        commitImport.Parameters.AddWithValue(id);
        commitImport.Parameters.AddWithValue(context.Job);
        commitImport.ExecuteNonQuery();
        transaction.Commit();

        Assert.Equal(409, Status(await rejection.WaitAsync(TimeSpan.FromSeconds(15))));
        Assert.False(WebsiteImportDisposition.Exists(context.Connection, null, Origin, id));
    }

    [StudioPostgresFact]
    public async Task FailedPublicSiteSynchronizationRemainsPendingAndRecovers()
    {
        using var context = Prepare();
        var id = Guid.NewGuid();
        WebsiteImportDisposition.RecordFailure(context.Connection, Origin, id, 1, "FixtureFailure", """{"kind":"Booking"}""");
        Assert.Equal(204, Status(WebsiteImportDisposition.Reject(context.Database, Origin, id, "admin", "Historical fixture")));
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["PublicSite:BaseUrl"] = Origin, ["PublicSite:IntegrationToken"] = new string('x', 40)
        }).Build();
        var handler = new DispositionHandler();
        var log = Microsoft.Extensions.Logging.Abstractions.NullLogger.Instance;
        var token = CancellationToken.None;
        using (var client = new PublicSiteClient(configuration, handler))
            await WebsiteImportDisposition.SyncAsync(context.Connection, client, Origin, log, token);
        Assert.False(IsSynchronized(context.Connection));

        using var restartedConnection = context.Database.OpenConnection();
        using (var unrelated = new PublicSiteClient(configuration, new DispositionHandler(healthy: true, wrongCorrelation: true)))
            await WebsiteImportDisposition.SyncAsync(restartedConnection, unrelated, Origin, log, token);
        Assert.False(IsSynchronized(restartedConnection));
        using var restartedClient = new PublicSiteClient(configuration, new DispositionHandler(healthy: true));
        await WebsiteImportDisposition.SyncAsync(restartedConnection, restartedClient, Origin, log, token);
        Assert.True(IsSynchronized(restartedConnection));
    }

    [StudioPostgresFact]
    public async Task StaffEndpointRequiresAnAdministratorConfirmationAndReason()
    {
        using var context = Prepare();
        var id = Guid.NewGuid();
        WebsiteImportDisposition.RecordFailure(context.Connection, Origin, id, 1, "FixtureFailure", """{"kind":"Booking"}""");
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Configuration["PublicSite:BaseUrl"] = Origin;
        builder.Services.AddSingleton(context.Database);
        builder.Services.AddAuthentication(CookieAuthenticationDefaults.AuthenticationScheme).AddCookie(options =>
            options.Events.OnRedirectToAccessDenied = http =>
            {
                http.Response.StatusCode = 403;
                return Task.CompletedTask;
            });
        builder.Services.AddAuthorization();
        await using var app = builder.Build();
        app.UseAuthentication();
        app.Use(async (http, next) =>
        {
            var role = http.Request.Headers["X-Fixture-Role"].ToString();
            http.User = new ClaimsPrincipal(new ClaimsIdentity(
                [new Claim(ClaimTypes.Name, "fixture-user"), new Claim(ClaimTypes.Role, role)], "fixture"));
            await next();
        });
        app.UseAuthorization();
        app.MapWebsiteImportDisposition();
        await app.StartAsync();
        using var client = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false })
            { BaseAddress = new Uri(app.Urls.Single()) };
        var path = $"/api/admin/website-imports/{id:D}/reject";
        client.DefaultRequestHeaders.Add("X-Fixture-Role", "Staff");
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync(path, new { confirmed = true, reason = "Fixture" })).StatusCode);
        client.DefaultRequestHeaders.Remove("X-Fixture-Role");
        client.DefaultRequestHeaders.Add("X-Fixture-Role", "Administrator");
        Assert.Equal(HttpStatusCode.BadRequest, (await client.PostAsJsonAsync(path, new { confirmed = true, reason = " " })).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await client.PostAsJsonAsync(path, new { confirmed = false, reason = "Fixture" })).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await client.PostAsJsonAsync(path, new { confirmed = true, reason = "Fixture" })).StatusCode);
        using var history = JsonDocument.Parse(await client.GetStringAsync("/api/admin/website-imports"));
        Assert.Equal("Permanently rejected", Assert.Single(history.RootElement.EnumerateArray()).GetProperty("disposition").GetString());
    }

    private static IntegratedWorkflowTests.WorkflowContext Prepare()
    {
        var context = new IntegratedWorkflowTests.WorkflowContext();
        try
        {
            WorkflowSchema.Ensure(context.Database);

            using var fulfillment = new NpgsqlCommand(
                "create table studio_job_fulfillment(operation_id uuid primary key,job_id uuid not null references studio_jobs(id))",
                context.Connection);
            fulfillment.ExecuteNonQuery();
            new Aegis.Studio.Web.Reminders.ClientReminderStore(context.Database, new ConfigurationBuilder().Build(), []).EnsureSchema();
            IntakeSchema.Ensure(context.Database);
            return context;
        }
        catch
        {
            context.Dispose();
            throw;
        }
    }

    private static bool IsSynchronized(NpgsqlConnection connection)
    {
        using var command = new NpgsqlCommand("select synced_at is not null from studio_website_import_rejections", connection);
        return command.ExecuteScalar() is true;
    }

    private sealed class DispositionHandler(bool healthy = false, bool wrongCorrelation = false) : HttpMessageHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var segments = request.RequestUri!.AbsolutePath.Split('/');
            Assert.Equal("import-rejection", segments[^1]);
            var body = await request.Content!.ReadFromJsonAsync<JsonElement>(cancellationToken);
            return new HttpResponseMessage(healthy ? HttpStatusCode.OK : HttpStatusCode.ServiceUnavailable)
            {
                Content = JsonContent.Create(new
                {
                    id = segments[^2], correlationId = wrongCorrelation ? Guid.NewGuid() : body.GetProperty("correlationId").GetGuid(),
                    disposition = "PermanentlyRejected"
                })
            };
        }
    }

    private static int? Status(IResult result) => Assert.IsAssignableFrom<IStatusCodeHttpResult>(result).StatusCode;
}
