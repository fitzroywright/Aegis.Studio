using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Pos;
using Common.Secrets;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Aegis.Studio.Web.GalleryCommerce;
using Aegis.Studio.Web.Finance;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.PublicApi;
using Npgsql;
using Xunit;
using static Aegis.Studio.Web.Workflow.WorkflowStore;

namespace Aegis.Studio.Web.Tests;

public sealed class GalleryCommerceStoreTests
{
    [StudioPostgresFact]
    public async Task Gallery_store_freezes_mixed_cart_and_grants_only_the_purchased_digital_version()
    {
        await using var fixture = await Fixture.Start();
        var store = fixture.Store;
        Assert.False(store.View(fixture.Publication, fixture.Client, true, false).Enabled);
        Assert.Throws<PublicApiException>(() => fixture.CreateMixed());
        fixture.Open();
        var view = store.View(fixture.Publication, fixture.Client, true, false);
        Assert.Equal(2, view.Products.Length);
        Assert.Contains(fixture.First, view.EligibleVersions);
        Assert.Contains(fixture.Second, view.EligibleVersions);
        var request = fixture.Mixed();
        var order = store.Create(fixture.Publication, fixture.Client, request, false);
        Assert.Equal(500m, order.Price.Net);
        Assert.Equal(60m, order.Price.Tax);
        Assert.Equal(560m, order.Price.Total);
        Assert.Equal(order.Id, store.Create(fixture.Publication, fixture.Client, request, false).Id);
        fixture.ChangeCatalogPrice();
        Assert.Equal(560m, store.Order(fixture.Publication, fixture.Client, order.Id).Price.Total);
        Assert.Throws<PublicApiException>(() => store.Downloads(fixture.Publication, fixture.Client, order.Id));
        var attempt = fixture.StartPayment(order.Id);
        Assert.Equal(56000, attempt.ExpectedAmountMinor);
        Assert.Equal("JMD", attempt.Currency);
        Assert.Throws<PublicApiException>(() => store.Reconcile(attempt, fixture.Observation(attempt) with { AmountMinor = 1 }, store.BeginVerification(attempt.Id)));
        Assert.Throws<PublicApiException>(() => store.Reconcile(attempt, fixture.Observation(attempt) with { Currency = "USD" }, store.BeginVerification(attempt.Id)));
        fixture.Reconcile(attempt, GalleryPaymentState.Captured);
        fixture.Reconcile(attempt, GalleryPaymentState.Pending);
        fixture.Reconcile(attempt, GalleryPaymentState.Captured);
        Assert.Equal([fixture.First], store.Downloads(fixture.Publication, fixture.Client, order.Id));
        Assert.Throws<PublicApiException>(() => store.Downloads(fixture.Publication, fixture.Client, order.Id, fixture.Second));
        Assert.Throws<PublicApiException>(() => store.Downloads(fixture.Publication, Guid.NewGuid(), order.Id));
        var production = Assert.Single(store.PrintOrders([fixture.Job]));
        Assert.Equal(order.Id, production.OrderId);
        var line = Assert.Single(production.Lines);
        Assert.Equal((fixture.Second, "8×10", "Lustre", 2, new GalleryPrintCrop(.1m, .1m, .8m, .8m)),
            (line.VersionId, line.Size, line.Finish, line.Quantity, line.Crop));
        Assert.Equal("Kings Plaza", production.Delivery!.Destination);
        Assert.Throws<PublicApiException>(() => store.UpdatePrintOrder(fixture.Job, order.Id, "Shipped", "operator"));
        store.UpdatePrintOrder(fixture.Job, order.Id, "ReadyForPickup", "operator");
        Assert.Equal("ReadyForPickup", store.Order(fixture.Publication, fixture.Client, order.Id).Fulfillment);
        Assert.Equal(1, fixture.Count("studio_gallery_sales"));
        Assert.Equal(1, fixture.Count("studio_gallery_receipt_outbox"));
        Assert.Equal(1, fixture.Count("studio_gallery_print_work_orders"));
        Assert.Equal(1, fixture.Count("studio_gallery_download_grants"));
        fixture.QueueReceipt();
        fixture.QueueReceipt();
        Assert.Equal(1, fixture.Count("studio_outbound_email"));
        fixture.Revoke();
        Assert.Throws<PublicApiException>(() => store.Downloads(fixture.Publication, fixture.Client, order.Id));
    }

    [StudioPostgresFact]
    public async Task Pending_attempt_keeps_its_provider_and_older_observations_cannot_release_a_refund()
    {
        await using var fixture = await Fixture.Start();
        fixture.Open();
        var store = fixture.Store;
        var order = fixture.Create([new(fixture.First, fixture.Digital, 1)]);
        var initial = fixture.StartPayment(order.Id);
        store.SaveGateway(new("second-provider", "sandbox"));
        var pending = store.ReserveAttempt(fixture.Publication, fixture.Client, order.Id);
        Assert.False(pending.Created);
        Assert.Equal(initial.Id, pending.Attempt.Id);
        var original = new Provider("first-provider", fixture.Observation(initial, GalleryPaymentState.Declined));
        var replacement = new Provider("second-provider", null);
        await GalleryCommerceEndpoints.Reconcile(store, initial, [original, replacement], default);
        Assert.Equal(1, original.Retrievals);
        Assert.Equal(0, replacement.Retrievals);
        Assert.Equal("Declined", store.Order(fixture.Publication, fixture.Client, order.Id).Status);
        Assert.Throws<PublicApiException>(() => store.Downloads(fixture.Publication, fixture.Client, order.Id));

        var later = fixture.StartPayment(order.Id);
        Assert.Equal("second-provider", later.Provider);
        var earlyVerification = store.BeginVerification(later.Id);
        var latestVerification = store.BeginVerification(later.Id);
        store.Reconcile(later, fixture.Observation(later), latestVerification);
        store.Reconcile(later, fixture.Observation(later, GalleryPaymentState.Pending), earlyVerification);
        Assert.Equal("Paid", store.Order(fixture.Publication, fixture.Client, order.Id).Status);
        Assert.Empty(store.PrintOrders([fixture.Job]));
        Assert.Equal("second-provider", store.PaidAttempt(order.Id)!.Provider);
        Assert.True(store.ReserveRefund(later));
        Assert.False(store.ReserveRefund(later));

        fixture.Reconcile(initial, GalleryPaymentState.Captured);
        Assert.True(store.Order(fixture.Publication, fixture.Client, order.Id).PaymentReview);
        Assert.Equal(1, fixture.Count("studio_gallery_sales"));
        Assert.Equal(1, fixture.Count("studio_gallery_download_grants"));
        var staleCapture = store.BeginVerification(later.Id);
        fixture.Reconcile(later, GalleryPaymentState.RefundPending);
        store.Reconcile(later, fixture.Observation(later), staleCapture);
        Assert.Throws<PublicApiException>(() => store.Downloads(fixture.Publication, fixture.Client, order.Id));
        fixture.Reconcile(later, GalleryPaymentState.Refunded);
        fixture.Reconcile(later, GalleryPaymentState.Captured);
        Assert.Equal("Refunded", store.Order(fixture.Publication, fixture.Client, order.Id).Status);
        Assert.Throws<PublicApiException>(() => store.Downloads(fixture.Publication, fixture.Client, order.Id));
    }

    [StudioPostgresFact]
    public async Task Print_only_orders_create_one_local_work_order_and_route_lab_lines_separately()
    {
        await using var fixture = await Fixture.Start();
        fixture.Open(lab: true);
        var store = fixture.Store;
        var order = fixture.Create([
            new(fixture.First, fixture.Print, 1, "8×10", "Lustre"),
            new(fixture.Second, fixture.LabProduct, 3, "8×10", "Lustre")
        ], fixture.Delivery, lab: true);
        var attempt = fixture.StartPayment(order.Id);
        fixture.Reconcile(attempt, GalleryPaymentState.Captured);
        fixture.Reconcile(attempt, GalleryPaymentState.Captured);
        Assert.Throws<PublicApiException>(() => store.Downloads(fixture.Publication, fixture.Client, order.Id));
        var studio = Assert.Single(store.PrintOrders([fixture.Job]));
        Assert.Single(studio.Lines);
        var labStore = new GalleryLabStore(fixture.Database);
        var pending = Assert.Single(labStore.Pending());
        var clock = new AdjustableTime();
        var lab = new TestGalleryPrintLab(clock);
        var lines = pending.Order.Lines.Where(line => line.Fulfillment == GalleryCommerceStore.Lab).ToArray();
        Assert.Equal(3, Assert.Single(lines).Quantity);
        var submission = new GalleryLabSubmission(order.Id, lines, pending.Order.Delivery!);
        var submitted = await lab.Submit(submission, default);
        Assert.Equal(submitted.Reference, (await lab.Submit(submission, default)).Reference);
        labStore.Record(pending, submitted);
        var tracking = Assert.Single(labStore.Pending());
        clock.Now = tracking.UpdatedAt.AddSeconds(20);
        labStore.Record(tracking, await lab.Status(tracking.Reference!, tracking.UpdatedAt, default));
        var customer = store.Order(fixture.Publication, fixture.Client, order.Id);
        Assert.Equal("Shipped", customer.LabStatus);
        Assert.StartsWith("TRACK-", customer.Tracking);
        Assert.Equal("Queued", customer.Fulfillment);
        Assert.Equal(1, fixture.Count("studio_gallery_print_work_orders"));
        Assert.Equal(1, fixture.Count("studio_gallery_lab_orders"));
    }

    [StudioPostgresFact]
    public async Task Signed_gallery_endpoints_keep_checkout_pending_until_the_original_gateway_confirms()
    {
        await using var fixture = await Fixture.Start();
        fixture.Open();
        var gateway = new HostedFixture();
        var builder = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = "Development" });
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Configuration["GalleryCommerce:Enabled"] = "true";
        builder.Configuration["GalleryCommerce:SandboxDatabase"] = fixture.DatabaseName;
        builder.Configuration["GalleryCommerce:PublicReturnOrigin"] = "https://example.invalid";
        builder.Configuration["BookingApi:Clients:gallery-test:V1Scopes:0"] = "gallery.commerce";
        builder.Services.AddSingleton(fixture.Database);
        builder.Services.AddSingleton(fixture.Store);
        builder.Services.AddSingleton(new GalleryLabStore(fixture.Database));
        builder.Services.AddSingleton<IGalleryPaymentGateway>(gateway);
        builder.Services.AddSingleton<JobAccessService>();
        builder.Services.AddSingleton<PosCatalogStore>();
        builder.Services.AddAuthorization();
        await using var app = builder.Build();
        var group = app.MapGroup("/api/public/v1").AllowAnonymous();
        group.AddEndpointFilter(async (context, next) =>
        {
            try { return await next(context); }
            catch (PublicApiException error) { return Results.Json(new { error.Code }, statusCode: error.Status); }
        });
        var mock = new MockGalleryCheckout(fixture.Database, null!, null!, builder.Configuration, builder.Environment);
        app.MapGalleryCommerce(group, new(builder.Configuration, new Secrets(), fixture.Database), mock);
        app.MapPost("/fixture/payments/capture", () =>
        {
            gateway.State = GalleryPaymentState.Captured;
            return Results.NoContent();
        });
        await app.StartAsync();

        using var client = new HttpClient { BaseAddress = new Uri(app.Urls.Single()) };
        var gallery = $"/api/public/v1/gallery-commerce/{fixture.Publication:D}/{fixture.Client:D}";
        async Task<HttpResponseMessage> Send(HttpMethod method, string path, object? payload = null, bool signed = true)
        {
            using var request = new HttpRequestMessage(method, path);
            var bytes = payload is null ? Array.Empty<byte>() : JsonSerializer.SerializeToUtf8Bytes(payload, PublicV1Store.Json);
            if (payload is not null)
            {
                request.Content = new ByteArrayContent(bytes);
                request.Content.Headers.ContentType = new("application/json");
            }
            if (signed)
            {
                var nonce = Guid.NewGuid().ToString("N");
                var timestamp = DateTimeOffset.UtcNow.ToUnixTimeSeconds().ToString();
                request.Headers.Add("X-Studio-Client", "gallery-test");
                request.Headers.Add("X-Studio-Nonce", nonce);
                request.Headers.Add("X-Studio-Timestamp", timestamp);
                request.Headers.Add("X-Studio-Signature", PublicV1Signing.Sign(Secrets.Integration,
                    PublicV1Signing.Canonical(method.Method, path, timestamp, nonce, bytes, "")));
            }
            return await client.SendAsync(request);
        }

        using var anonymous = await Send(HttpMethod.Get, gallery + "/", signed: false);
        Assert.Equal(HttpStatusCode.Unauthorized, anonymous.StatusCode);
        var cart = fixture.Mixed();
        using var created = await Send(HttpMethod.Post, gallery + "/orders", cart);
        Assert.Equal(HttpStatusCode.OK, created.StatusCode);
        var path = gallery + "/orders/" + cart.Id;
        using var pending = await Send(HttpMethod.Post, path + "/payment", new { });
        Assert.Equal(HttpStatusCode.OK, pending.StatusCode);
        Assert.Equal(56000, gateway.Expected!.AmountMinor);
        Assert.Equal("JMD", gateway.Expected.Currency);
        Assert.Equal(cart.Id, (await created.Content.ReadFromJsonAsync<GalleryOrderView>())!.Id);
        using var locked = await Send(HttpMethod.Get, path + "/downloads");
        Assert.Equal(HttpStatusCode.Forbidden, locked.StatusCode);
        fixture.Store.SaveGateway(new("disabled", "sandbox"));
        using var unconfirmed = await Send(HttpMethod.Post, path + "/reconcile", new { });
        Assert.Equal("Pending", (await unconfirmed.Content.ReadFromJsonAsync<GalleryOrderView>())!.Status);
        gateway.State = GalleryPaymentState.Captured;
        using var paid = await Send(HttpMethod.Post, path + "/reconcile", new { });
        Assert.Equal("Paid", (await paid.Content.ReadFromJsonAsync<GalleryOrderView>())!.Status);
        using var grant = await Send(HttpMethod.Get, path + "/downloads?version=" + fixture.First);
        Assert.Equal(HttpStatusCode.OK, grant.StatusCode);
        Assert.Equal(1, fixture.Count("studio_gallery_sales"));
        Assert.Single(fixture.Store.PrintOrders([fixture.Job]));
        if (Environment.GetEnvironmentVariable("STUDIO_GALLERY_JOURNEY_NODE") is { Length: > 0 } node)
        {
            fixture.Store.SaveGateway(new(gateway.Name, "sandbox"));
            await RunReferenceSiteJourney(node, app.Urls.Single(), fixture);
            Assert.Equal(2, fixture.Count("studio_gallery_sales"));
            Assert.Equal(2, fixture.Store.PrintOrders([fixture.Job]).Length);
        }
    }

    private static async Task RunReferenceSiteJourney(string node, string studio, Fixture fixture)
    {
        var root = new DirectoryInfo(AppContext.BaseDirectory);
        while (root is not null && !Directory.Exists(Path.Combine(root.FullName, "Aegis.Studio.PublicSite")))
            root = root.Parent;
        Assert.NotNull(root);
        var script = Path.Combine(root.FullName, "tests", "ui", "fixtures", "gallery-commerce-journey.mjs");
        var start = new ProcessStartInfo(node)
        {
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true, UseShellExecute = false
        };
        start.ArgumentList.Add(script);
        using var process = Assert.IsType<Process>(Process.Start(start));
        var output = process.StandardOutput.ReadToEndAsync();
        var errors = process.StandardError.ReadToEndAsync();
        await process.StandardInput.WriteAsync(JsonSerializer.Serialize(new
        {
            studio, secret = Secrets.Integration, publication = fixture.Publication, client = fixture.Client,
            first = fixture.First, second = fixture.Second, digital = fixture.Digital, print = fixture.Print
        }));
        process.StandardInput.Close();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(35));
        try { await process.WaitForExitAsync(timeout.Token); }
        catch (OperationCanceledException) { process.Kill(entireProcessTree: true); throw; }
        Assert.True(process.ExitCode == 0, await output + await errors);
    }

    private sealed class HostedFixture : IGalleryPaymentGateway
    {
        public string Name => "first-provider";
        public GalleryPaymentState State { get; set; } = GalleryPaymentState.Pending;
        public GalleryPaymentRequest? Expected { get; private set; }
        public Task<GalleryHostedPayment> Start(string mode, GalleryPaymentRequest payment, CancellationToken cancellationToken)
        {
            Assert.Equal("sandbox", mode);
            Expected = payment;
            State = GalleryPaymentState.Pending;
            return Task.FromResult(new GalleryHostedPayment("sandbox-" + payment.Reference, new("https://example.invalid/checkout")));
        }
        public Task<GalleryPaymentObservation?> Retrieve(string mode, string reference, CancellationToken cancellationToken)
        {
            Assert.Equal("sandbox", mode);
            Assert.Equal("sandbox-" + Expected!.Reference, reference);
            return Task.FromResult<GalleryPaymentObservation?>(new(Expected!.Reference, reference, Expected.AmountMinor, Expected.Currency, State));
        }
        public Task Refund(string mode, string reference, CancellationToken cancellationToken) => throw new NotSupportedException();
    }

    private sealed class Secrets : ISecretProvider
    {
        public const string Integration = "test-integration-signed-gallery-fixture";
        public Task<string?> GetAsync(string name, CancellationToken cancellationToken = default) =>
            Task.FromResult(name == "BookingApi:Clients:gallery-test:Secret" ? Integration : null);
        public async Task<string> GetRequiredAsync(string name, CancellationToken cancellationToken = default) =>
            (await GetAsync(name, cancellationToken))!;
    }

    private sealed class AdjustableTime : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = DateTimeOffset.UtcNow;
        public override DateTimeOffset GetUtcNow() => Now;
    }

    private sealed class Provider(string name, GalleryPaymentObservation? result) : IGalleryPaymentGateway
    {
        public int Retrievals { get; private set; }
        public string Name => name;
        public Task<GalleryHostedPayment> Start(string mode, GalleryPaymentRequest payment, CancellationToken cancellationToken) => throw new NotSupportedException();
        public Task Refund(string mode, string reference, CancellationToken cancellationToken) => throw new NotSupportedException();
        public Task<GalleryPaymentObservation?> Retrieve(string mode, string reference, CancellationToken cancellationToken)
        {
            ++Retrievals;
            return Task.FromResult(result);
        }
    }

    private sealed class Fixture(string root, string schema, NpgsqlDataSource dataSource) : IAsyncDisposable
    {
        private const string Email = "fixture@example.invalid";
        public StudioDatabase Database { get; } = new(dataSource);
        public string DatabaseName => new NpgsqlConnectionStringBuilder(root).Database!;
        public GalleryCommerceStore Store => new(Database, TimeProvider.System);
        public Guid Job { get; } = Guid.NewGuid();
        public Guid Publication { get; } = Guid.NewGuid();
        public Guid Client { get; } = Guid.NewGuid();
        public Guid First { get; } = Guid.NewGuid();
        public Guid Second { get; } = Guid.NewGuid();
        public Guid Digital { get; } = Guid.NewGuid();
        public Guid Print { get; } = Guid.NewGuid();
        public Guid LabProduct { get; } = Guid.NewGuid();
        public GalleryDelivery Delivery { get; } = new("Pickup", "Fixture customer", "Kings Plaza");

        public static async Task<Fixture> Start()
        {
            var connectionString = Environment.GetEnvironmentVariable("STUDIO_TEST_POSTGRES")!;
            var schema = "studio_gallery_commerce_" + Guid.NewGuid().ToString("N");
            await using (var connection = new NpgsqlConnection(connectionString))
            {
                await connection.OpenAsync();
                Sql(connection, null, $"create schema {schema}");
            }
            var selected = new NpgsqlConnectionStringBuilder(connectionString) { SearchPath = schema };
            var dataSource = new NpgsqlDataSourceBuilder(selected.ConnectionString)
                .UsePhysicalConnectionInitializer(connection => Sql(connection, null, $"set search_path to {schema}"),
                    connection => { Sql(connection, null, $"set search_path to {schema}"); return Task.CompletedTask; })
                .Build();
            var fixture = new Fixture(connectionString, schema, dataSource);
            fixture.Initialize();
            return fixture;
        }

        private void Initialize()
        {
            using var connection = Database.OpenConnection();
            Sql(connection, null, """
                create table studio_booking_api_nonces(client_id text,nonce text,used_at_utc timestamptz,primary key(client_id,nonce));
                create table studio_jobs(id uuid primary key,client_id uuid,workspace_id uuid,title text,status text);
                create table studio_workspaces(id uuid primary key,email_address text,is_enabled boolean);
                create table studio_workflow_publications(id uuid primary key,job_id uuid,submission_id uuid,created_at_utc timestamptz);
                create table studio_workflow_submissions(id uuid primary key,kind text,status text,manifest jsonb);
                create table studio_gallery_exports(publication_id uuid,job_id uuid,client_id uuid,state text);
                create table studio_asset_versions(id uuid primary key,job_id uuid,asset_key text,file_name text);
                create table studio_media_assets(id uuid primary key,job_id uuid,asset_key text,deleted_at_utc timestamptz);
                create table studio_pos_catalog(id uuid primary key,code text,name text,category text,unit_price numeric,is_active boolean,
                    sort_order integer,updated_at_utc timestamptz,description text,estimated_cost numeric,tax_rate numeric,
                    options jsonb,requires_production boolean,work_order_template_id uuid,bundle jsonb,price_list_key text,
                    thumbnail_url text,tax_category_id uuid,tax_inclusive boolean,discount_eligible boolean);
                create table studio_pricing_configuration(singleton boolean primary key,configuration jsonb not null);
                create table studio_conversations(id uuid primary key,workspace_id uuid,subject text,contact_name text,contact_address text,
                    channel text,is_closed boolean,created_at_utc timestamptz,client_id uuid);
                create table studio_outbound_email(id uuid primary key,conversation_id uuid,from_address text,to_address text,subject text,body text,
                    status text,created_at_utc timestamptz,kind text,sent_by_user_name text,sending_identity_type text,delivery_channel text,delivery_metadata jsonb);
                """);
            Sql(connection, null, "insert into studio_pricing_configuration values(true,$1::jsonb)",
                JsonSerializer.Serialize(PricingConfiguration.Default, PricingConfigurationStore.Json));
            var workspace = Guid.NewGuid();
            var submission = Guid.NewGuid();
            Sql(connection, null, "insert into studio_workspaces values($1,'staff@example.invalid',true)", workspace);
            Sql(connection, null, "insert into studio_jobs values($1,$2,$3,'Test portraits','Ready for Delivery')", Job, Client, workspace);
            Sql(connection, null, "insert into studio_workflow_publications values($1,$2,$3,now())", Publication, Job, submission);
            Sql(connection, null, "insert into studio_workflow_submissions values($1,'Finished','Approved',$2::jsonb)", submission,
                JsonSerializer.Serialize(new[] { new { versionId = First }, new { versionId = Second } }));
            Sql(connection, null, "insert into studio_gallery_exports values($1,$2,$3,'Published')", Publication, Job, Client);
            Sql(connection, null, "insert into studio_asset_versions values($1,$2,'one','portrait.jpg'),($3,$2,'two','family.jpg')", First, Job, Second);
            Sql(connection, null, "insert into studio_media_assets values($1,$2,'one',null),($3,$2,'two',null)", Guid.NewGuid(), Job, Guid.NewGuid());
            AddProduct(connection, Digital, "DIGITAL", 300m, 20m, "{}", false);
            AddProduct(connection, Print, "STUDIO", 100m, 0m, """{"Size":["8×10"],"Finish":["Lustre"]}""", true);
            AddProduct(connection, LabProduct, "LAB", 125m, 0m, """{"Size":["8×10"],"Finish":["Lustre"]}""", true);
            connection.Close();
            Store.EnsureSchema();
        }

        private static void AddProduct(NpgsqlConnection connection, Guid id, string name, decimal price, decimal tax, string options, bool production) =>
            Sql(connection, null, """
                insert into studio_pos_catalog values($1,$2,$2,'Photography',$3,true,1,now(),'',0,$4,$5::jsonb,
                    $6,null,'[]'::jsonb,'Standard','',null,null,true)
                """, id, name, price, tax, options, production);

        public void Open(bool lab = false)
        {
            GalleryOffer[] offers = [new(Digital, GalleryCommerceStore.Digital), new(Print, GalleryCommerceStore.Studio)];
            if (lab) offers = [.. offers, new(LabProduct, GalleryCommerceStore.Lab)];
            Store.SaveGateway(new("first-provider", "sandbox"));
            Store.SaveSettings(Job, Publication, new(true, offers), lab);
        }

        public GalleryCart Mixed() => new(Guid.NewGuid(), Email, [
            new(First, Digital, 1), new(Second, Print, 2, "8×10", "Lustre", new(.1m, .1m, .8m, .8m))
        ], Delivery);

        public GalleryOrderView CreateMixed() => Store.Create(Publication, Client, Mixed(), false);
        public GalleryOrderView Create(GalleryCartLine[] lines, GalleryDelivery? delivery = null, bool lab = false) =>
            Store.Create(Publication, Client, new(Guid.NewGuid(), Email, lines, delivery), lab);

        public GalleryAttempt StartPayment(Guid order)
        {
            var attempt = Store.ReserveAttempt(Publication, Client, order);
            Assert.True(attempt.Created);
            Store.SaveCheckout(attempt.Attempt, new("TEST-" + attempt.Attempt.Reference, new("https://example.invalid/checkout")));
            return Store.LatestAttempt(Publication, Client, order)!;
        }

        public GalleryPaymentObservation Observation(GalleryAttempt attempt, GalleryPaymentState state = GalleryPaymentState.Captured) =>
            new(attempt.Reference, attempt.TransactionReference!, attempt.ExpectedAmountMinor, attempt.Currency, state);

        public void Reconcile(GalleryAttempt attempt, GalleryPaymentState state) =>
            Store.Reconcile(attempt, Observation(attempt, state), Store.BeginVerification(attempt.Id));

        public void ChangeCatalogPrice()
        {
            using var connection = Database.OpenConnection();
            Sql(connection, null, "update studio_pos_catalog set unit_price=9999");
        }
        public void Revoke()
        {
            using var connection = Database.OpenConnection();
            Sql(connection, null, "update studio_gallery_exports set state='Revoked'");
        }
        public void QueueReceipt() => new GalleryLabStore(Database).QueueReceipts(Email);
        public long Count(string table)
        {
            using var connection = Database.OpenConnection();
            return (long)Scalar(connection, null, "select count(*) from " + table)!;
        }
        public async ValueTask DisposeAsync()
        {
            await dataSource.DisposeAsync();
            await using var connection = new NpgsqlConnection(root);
            await connection.OpenAsync();
            Sql(connection, null, $"drop schema {schema} cascade");
        }
    }
}
