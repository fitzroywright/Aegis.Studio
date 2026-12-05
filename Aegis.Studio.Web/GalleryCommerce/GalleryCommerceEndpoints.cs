using System.Security.Claims;
using System.Text.Json;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Pos;
using Aegis.Studio.Web.PublicApi;
using Aegis.Studio.Web.Workflow;

namespace Aegis.Studio.Web.GalleryCommerce;

internal static class GalleryCommerceEndpoints
{
    private const string Scope = "gallery.commerce";
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    internal static void AddGalleryCommerce(this IServiceCollection services)
    {
        services.AddSingleton(TimeProvider.System);
        services.AddSingleton<GalleryCommerceStore>();
        services.AddHttpClient<WiPayGalleryGateway>(client => client.Timeout = TimeSpan.FromSeconds(8))
            .ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false })
            .RedactLoggedHeaders(["X-WAPI-Key"]);
        services.AddTransient<IGalleryPaymentGateway>(services => services.GetRequiredService<WiPayGalleryGateway>());
        services.AddSingleton<GalleryLabStore>();
        services.AddSingleton<IGalleryPrintLab, TestGalleryPrintLab>();
        services.AddHostedService<GalleryCommerceDeliveryWorker>();
    }

    internal static bool Enabled(IConfiguration configuration, IHostEnvironment environment) =>
        configuration.GetValue<bool>("GalleryCommerce:Enabled") && (environment.IsDevelopment() || environment.IsEnvironment("Demo"));

    internal static void MapGalleryCommerce(this WebApplication app, RouteGroupBuilder publicApi,
        PublicV1Security security, MockGalleryCheckout mockGallery)
    {
        if (!Enabled(app.Configuration, app.Environment))
            return;
        var database = app.Services.GetRequiredService<StudioDatabase>();
        using (var connection = database.OpenConnection())
        {
            var expected = app.Configuration["GalleryCommerce:SandboxDatabase"];
            if (string.IsNullOrWhiteSpace(expected) || !string.Equals(connection.Database, expected, StringComparison.Ordinal))
                throw new InvalidOperationException("Gallery sandbox commerce requires an explicitly named isolated database.");
        }
        var store = app.Services.GetRequiredService<GalleryCommerceStore>();
        store.EnsureSchema();
        var lab = app.Services.GetRequiredService<GalleryLabStore>();
        var labEnabled = app.Configuration.GetValue<bool>("GalleryCommerce:TestLabEnabled");

        app.MapGet("/api/gallery-commerce/options", (ClaimsPrincipal user) =>
            Results.Ok(new { canManageGateway = user.IsInRole("Administrator"), testLabEnabled = labEnabled })).RequireAuthorization();
        app.MapGet("/api/production/gallery-print-orders", (ClaimsPrincipal user, JobAccessService access) =>
            Results.Ok(store.PrintOrders(access.GetPermissionMap(user)
                .Where(entry => user.IsInRole("Administrator") || entry.Value.ManageProduction)
                .Select(entry => entry.Key).ToArray()))).RequireAuthorization();

        var administrator = app.MapGroup("/api/admin/gallery-commerce").RequireAuthorization(policy => policy.RequireRole("Administrator"));
        administrator.MapGet("/gateway", () => Results.Ok(new { selection = store.Gateway(), providers = new[] { "disabled", WiPayGalleryGateway.Provider }, modes = new[] { WiPayGalleryGateway.Sandbox } }));
        administrator.MapPut("/gateway", (GalleryGatewaySelection selection) => Staff(() =>
        {
            if (selection.Provider is not ("disabled" or WiPayGalleryGateway.Provider) || selection.Mode != WiPayGalleryGateway.Sandbox)
                throw new ArgumentException("Choose a supported sandbox gateway. Live gallery processing is disabled.");
            store.SaveGateway(selection);
            return Results.Ok(selection);
        }));
        administrator.MapPost("/orders/{order:guid}/refund", async (Guid order, IEnumerable<IGalleryPaymentGateway> gateways, CancellationToken cancellationToken) =>
            await Staff(async () =>
            {
                RequireExternal(app.Configuration);
                var attempt = store.PaidAttempt(order) ?? throw new PublicApiException(404, "payment_unavailable", "No captured gallery payment was found.");
                await Reconcile(store, attempt, gateways, cancellationToken);
                if (!store.ReserveRefund(attempt))
                    throw new PublicApiException(409, "refund_unavailable", "This payment is already under review or refund is unavailable.");
                await Gateway(gateways, attempt.Provider).Refund(attempt.Mode, attempt.TransactionReference!, cancellationToken);
                return Results.Accepted();
            }));

        var jobs = app.MapGroup("/api/jobs/{job:guid}/gallery-commerce").RequireAuthorization();
        jobs.MapGet("/stores/{publication:guid}", (Guid job, Guid publication, ClaimsPrincipal user, JobAccessService access,
            PosCatalogStore catalog) => Manage(user, access, job) ? Staff(() =>
            {
                if (mockGallery.Claims(publication))
                    return Results.NotFound();
                var settings = store.Settings(job, publication);
                return Results.Ok(new { settings, products = catalog.GetAll(true)
                    .Where(product => product.IsActive || settings.Offers.Any(offer => offer.ProductId == product.Id))
                    .Select(product => new { product.Id, product.Name, product.Code, product.IsActive,
                        product.RequiresProduction, product.Options, product.Bundle, product.UnitPrice }), testLabEnabled = labEnabled });
            }) : Results.Forbid());
        jobs.MapPut("/stores/{publication:guid}", (Guid job, Guid publication, GalleryStoreSettings settings, ClaimsPrincipal user, JobAccessService access) =>
            Manage(user, access, job) ? Staff(() =>
            {
                if (mockGallery.Claims(publication))
                    throw new ArgumentException("This gallery belongs to the isolated simulator.");
                return Results.Ok(store.SaveSettings(job, publication, settings, labEnabled));
            }) : Results.Forbid());
        jobs.MapGet("/print-orders", (Guid job, ClaimsPrincipal user, JobAccessService access) =>
            Manage(user, access, job) ? Results.Ok(store.PrintOrders([job])) : Results.Forbid());
        jobs.MapPut("/print-orders/{id:guid}", (Guid job, Guid id, GalleryFulfillmentUpdate update, ClaimsPrincipal user, JobAccessService access) =>
            Manage(user, access, job) ? Staff(() =>
            {
                store.UpdatePrintOrder(job, id, update.Status, WorkflowStore.Name(user));
                return Results.NoContent();
            }) : Results.Forbid());
        jobs.MapGet("/lab-orders", (Guid job, ClaimsPrincipal user, JobAccessService access) =>
            Manage(user, access, job) ? Results.Ok(lab.Orders(job)) : Results.Forbid());

        var gallery = publicApi.MapGroup("/gallery-commerce/{publication:guid}/{client:guid}");
        gallery.AddEndpointFilter(async (request, next) =>
        {
            if (request.HttpContext.Request.RouteValues.TryGetValue("publication", out var value) &&
                Guid.TryParse(value?.ToString(), out var publication) && mockGallery.Claims(publication))
                return Results.NotFound();
            try { return await next(request); }
            catch (GalleryPaymentUnavailableException error)
            {
                return Failure(503, "gateway_unavailable", error.Message);
            }
        });
        gallery.MapGet("/", async (Guid publication, Guid client, HttpContext context) =>
        {
            await security.Integration(context, Scope, []);
            return Results.Ok(store.View(publication, client, !ExternalIntegrationIsolation.Enabled(app.Configuration), labEnabled));
        });
        gallery.MapPost("/orders", async (Guid publication, Guid client, HttpContext context) =>
        {
            var body = await PublicV1Endpoints.Body(context);
            await security.Integration(context, Scope, body);
            RequireExternal(app.Configuration);
            var cart = JsonSerializer.Deserialize<GalleryCart>(body, Json) ?? throw new JsonException();
            return Results.Ok(store.Create(publication, client, cart, labEnabled));
        });
        gallery.MapGet("/orders/{id:guid}", async (Guid publication, Guid client, Guid id, HttpContext context) =>
        {
            await security.Integration(context, Scope, []);
            return Results.Ok(store.Order(publication, client, id));
        });
        gallery.MapPost("/orders/{id:guid}/payment", async (Guid publication, Guid client, Guid id,
            HttpContext context, IEnumerable<IGalleryPaymentGateway> gateways) =>
        {
            var body = await PublicV1Endpoints.Body(context);
            await security.Integration(context, Scope, body);
            RequireExternal(app.Configuration);
            var returnUrl = ReturnUrl(app.Configuration, publication);
            var reserved = store.ReserveAttempt(publication, client, id);
            if (!reserved.Created)
                return Results.Ok(new { checkoutUrl = reserved.Attempt.State == "Pending" ? reserved.Attempt.CheckoutUrl : null, status = reserved.Attempt.State });

            var attempt = reserved.Attempt;
            try
            {
                var hosted = await Gateway(gateways, attempt.Provider).Start(attempt.Mode,
                    new(attempt.Reference, attempt.ExpectedAmountMinor, attempt.Currency, reserved.Order.Email, returnUrl),
                    context.RequestAborted);
                store.SaveCheckout(attempt, hosted);
                return Results.Ok(new { checkoutUrl = hosted.CheckoutUrl.AbsoluteUri, status = "Pending" });
            }
            catch
            {
                // A checkout cannot be paid if its URL was neither saved nor returned to the buyer.
                store.FailStart(attempt.Id);
                throw;
            }
        });
        gallery.MapPost("/orders/{id:guid}/reconcile", async (Guid publication, Guid client, Guid id,
            HttpContext context, IEnumerable<IGalleryPaymentGateway> gateways) =>
        {
            var body = await PublicV1Endpoints.Body(context);
            await security.Integration(context, Scope, body);
            RequireExternal(app.Configuration);
            var attempt = store.PaidAttempt(id);
            // Authorize ownership before querying any payment provider.
            var latest = store.LatestAttempt(publication, client, id);
            if ((attempt ?? latest) is { TransactionReference: not null } current)
                await Reconcile(store, current, gateways, context.RequestAborted);
            return Results.Ok(store.Order(publication, client, id));
        });
        gallery.MapGet("/orders/{id:guid}/downloads", async (Guid publication, Guid client, Guid id, Guid? version, HttpContext context) =>
        {
            await security.Integration(context, Scope, []);
            return Results.Ok(new { versions = store.Downloads(publication, client, id, version) });
        });

        publicApi.MapPost("/gallery-payments/wipay/sandbox", async (HttpContext context, WiPayGalleryGateway gateway,
            IEnumerable<IGalleryPaymentGateway> gateways) =>
        {
            RequireExternal(app.Configuration);
            var body = await PublicV1Endpoints.Body(context);
            GalleryPaymentSignal? signal;
            try { signal = await gateway.VerifyWebhook(WiPayGalleryGateway.Sandbox, context.Request.Headers, body, context.RequestAborted); }
            catch (GalleryPaymentUnavailableException error) { return Failure(503, "gateway_unavailable", error.Message); }
            if (signal is null)
                return Results.Unauthorized();

            var attempt = store.FindAttempt(gateway.Name, WiPayGalleryGateway.Sandbox, signal.Reference);
            if (attempt is null)
                return Results.NoContent();
            if (attempt.TransactionReference is null && attempt.State == "Starting")
                return Failure(503, "checkout_initializing", "Retry after the checkout has initialized.");
            if (attempt.TransactionReference != signal.TransactionReference)
                return Results.NoContent();
            try { await Reconcile(store, attempt, gateways, context.RequestAborted); }
            catch (GalleryPaymentUnavailableException error) { return Failure(503, "gateway_unavailable", error.Message); }
            return Results.NoContent();
        });
    }

    internal static async Task Reconcile(GalleryCommerceStore store, GalleryAttempt attempt,
        IEnumerable<IGalleryPaymentGateway> gateways, CancellationToken cancellationToken)
    {
        if (attempt.TransactionReference is not { } reference)
            return;
        var verification = store.BeginVerification(attempt.Id);
        var observation = await Gateway(gateways, attempt.Provider).Retrieve(attempt.Mode, reference, cancellationToken);
        if (observation is not null)
            store.Reconcile(attempt, observation, verification);
    }

    private static bool Manage(ClaimsPrincipal user, JobAccessService access, Guid job) =>
        user.IsInRole("Administrator") || access.HasPermission(user, job, "ManageProduction");

    private static IGalleryPaymentGateway Gateway(IEnumerable<IGalleryPaymentGateway> gateways, string provider) =>
        gateways.SingleOrDefault(gateway => gateway.Name == provider) ?? throw new GalleryPaymentUnavailableException();

    private static void RequireExternal(IConfiguration configuration)
    {
        if (ExternalIntegrationIsolation.Enabled(configuration))
            throw new GalleryPaymentUnavailableException("Gallery payment integrations are paused.");
    }

    private static Uri ReturnUrl(IConfiguration configuration, Guid publication)
    {
        if (!Uri.TryCreate(configuration["GalleryCommerce:PublicReturnOrigin"], UriKind.Absolute, out var origin) ||
            origin.Scheme != Uri.UriSchemeHttps || origin.UserInfo.Length != 0 || origin.PathAndQuery != "/" || origin.Fragment.Length != 0)
            throw new GalleryPaymentUnavailableException("Configure the gallery payment return origin.");
        return new Uri(origin, "/gallery-payment-return/" + publication.ToString("D"));
    }

    private static IResult Failure(int status, string code, string message) => Results.Json(new { code, message }, statusCode: status);
    private static IResult Staff(Func<IResult> action)
    {
        try { return action(); }
        catch (ArgumentException error) { return Failure(400, "invalid_gallery_commerce", error.Message); }
        catch (PublicApiException error) { return Failure(error.Status, error.Code, error.Message); }
    }
    private static async Task<IResult> Staff(Func<Task<IResult>> action)
    {
        try { return await action(); }
        catch (GalleryPaymentUnavailableException error) { return Failure(503, "gateway_unavailable", error.Message); }
        catch (PublicApiException error) { return Failure(error.Status, error.Code, error.Message); }
    }
}

internal sealed record GalleryFulfillmentUpdate(string Status);
