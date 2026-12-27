using Aegis.Studio.Web.Messaging.WhatsApp;
using Aegis.Studio.Web.GalleryCommerce;
using Aegis.Studio.Web.Finance;
using Aegis.Studio.Web.Workflow;
using Aegis.Studio.Web.Media;
using Aegis.Studio.Web.FrontDesk;
using Aegis.Studio.Web.WorkspaceJobs;
using Aegis.Studio.Web.Versioning;
using System.Security.Claims;
using System.Text.Json.Serialization;
using Aegis.Pos.Core;
using Aegis.Studio.Application.EmailRouting;
using Aegis.Studio.Domain.Bookings;
using Aegis.Studio.Web;
using Aegis.Studio.Web.Authentication;
using Aegis.Studio.Web.Bookings;
using Aegis.Studio.Web.Configuration;
using Aegis.Studio.Web.Diagnostics;
using Aegis.Studio.Web.Email;
using Aegis.Studio.Web.Galleries;
using Aegis.Studio.Web.Messaging;
using Aegis.Studio.Web.Notifications;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Pos;
using Aegis.Studio.Web.Calendars;
using Aegis.Studio.Web.Production;
using Aegis.Studio.Web.Profiles;
using Aegis.Studio.Web.Scheduling;
using Aegis.Studio.Web.Storage;
using Aegis.Studio.Web.WorkDay;
using Common.Diagnostics;
using Common.Secrets;
using Common.Security.Hosting;
using Common.Security.Abstractions;
using Common.Security.Models;
using Common.Storage;
using Common.Registration;
using Common.Security.Integration;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.HttpOverrides;
using Npgsql;

if (args.FirstOrDefault() == "maintenance")
{
    Environment.ExitCode = await StudioMaintenanceCommand.RunAsync(args.Skip(1).ToArray());
    return;
}

WebApplicationBuilder builder = WebApplication.CreateBuilder(args);
bool externalIntegrationsIsolated = ExternalIntegrationIsolation.Configure(builder.Configuration, builder.Environment);
if (externalIntegrationsIsolated)
{
    builder.Services.AddTransient<ExternalIntegrationIsolationHandler>();
    builder.Services.ConfigureHttpClientDefaults(client => client.AddHttpMessageHandler<ExternalIntegrationIsolationHandler>());
}
string operationsLogInstanceId = builder.Configuration["Service:Identity"]?.Trim() ?? Environment.MachineName;
string operationsLogIdentityFile = builder.Configuration["Aegis:Registration:IdentityFile"]
    ?? (OperatingSystem.IsWindows()
        ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "Aegis", "Studio", "registration-identity.json")
        : "/var/lib/aegis/studio/registration-identity.json");
if (!externalIntegrationsIsolated) builder.Services.AddAegisOperationsLogging(builder.Configuration, "Aegis.Studio", operationsLogInstanceId, operationsLogIdentityFile, builder.Environment.EnvironmentName);
builder.Services.ConfigureHttpJsonOptions(options => options.SerializerOptions.Converters.Add(new JsonStringEnumConverter()));
builder.Services.AddSignalR();
builder.Services.AddStudioEngineeringDiagnostics();
if (!externalIntegrationsIsolated) builder.Services.AddHostedService<Aegis.Studio.Web.OperationsTelemetryPublisher>();
builder.Services.AddSingleton<StudioOperationsFlowPublisher>();
if (!externalIntegrationsIsolated) builder.Services.AddHostedService(sp => sp.GetRequiredService<StudioOperationsFlowPublisher>());

ISecretProvider secretProvider = CommonSecretProviderFactory.Create(builder.Configuration);
builder.Services.AddSingleton(secretProvider);

string storageProvider = builder.Configuration["Storage:Provider"]?.Trim()
    ?? throw new InvalidOperationException("Storage:Provider must be configured.");
string? storageProviderSecret = null;
string? s3AccessKeyId = null;
string? s3SecretAccessKey = null;

if (storageProvider.Equals("SharePoint", StringComparison.OrdinalIgnoreCase))
{
    string secretName = builder.Configuration["Storage:SharePoint:ClientSecretName"]?.Trim()
        ?? "storage/sharepoint/client-secret";
    storageProviderSecret = await secretProvider.GetAsync(secretName);
}
else if (storageProvider.Equals("AzureBlob", StringComparison.OrdinalIgnoreCase))
{
    string secretName = builder.Configuration["Storage:AzureBlob:ConnectionStringSecretName"]?.Trim()
        ?? "storage/azureblob/connection-string";
    storageProviderSecret = await secretProvider.GetAsync(secretName);
}
else if (storageProvider.Equals("S3", StringComparison.OrdinalIgnoreCase))
{
    string accessKeySecretName = builder.Configuration["Storage:S3:AccessKeyIdSecretName"]?.Trim()
        ?? "storage/s3/access-key-id";
    string secretKeySecretName = builder.Configuration["Storage:S3:SecretAccessKeySecretName"]?.Trim()
        ?? "storage/s3/secret-access-key";
    s3AccessKeyId = await secretProvider.GetAsync(accessKeySecretName);
    s3SecretAccessKey = await secretProvider.GetAsync(secretKeySecretName);
}
else if (storageProvider.Equals("AmazonS3", StringComparison.OrdinalIgnoreCase))
{
    string secretName = builder.Configuration["Storage:AmazonS3:SecretAccessKeyName"]?.Trim()
        ?? "storage/amazons3/secret-access-key";
    storageProviderSecret = await secretProvider.GetAsync(secretName);
}

StorageTargetOptions storageTarget = StorageTargetOptions.FromConfiguration(
    builder.Configuration,
    storageProviderSecret,
    s3AccessKeyId: s3AccessKeyId,
    s3SecretAccessKey: s3SecretAccessKey);

if (storageTarget.Kind is StorageTargetKind.LocalFolder or StorageTargetKind.NetworkFolder &&
    !Path.IsPathRooted(storageTarget.RootPath))
{
    storageTarget = storageTarget with
    {
        RootPath = Path.GetFullPath(Path.Combine(builder.Environment.ContentRootPath, storageTarget.RootPath!))
    };
}
builder.Services.AddCommonStorage(storageTarget);

builder.Services.AddCommonDiagnostics();
builder.Services.AddSingleton(new DiagnosticLevelExecutionOptions
{
    Application = "Aegis.Studio",
    Component = "Aegis.Studio.Web",
    InstanceId = operationsLogInstanceId,
    CatalogVersion = "1"
});
builder.Services.AddSingleton(new DiagnosticLevelStoreOptions
{
    Path = builder.Configuration["Aegis:Diagnostics:StorePath"]?.Trim()
        ?? Path.Combine(builder.Environment.ContentRootPath, "data", "diagnostic-level", "studio.db")
});
builder.Services.AddSingleton<IDiagnosticLevelRequestCredentialProvider, CommonSecretsDiagnosticLevelRequestCredentialProvider>();
builder.Services.AddDiagnosticLevelTest<BasicRuntimeIdentityDiagnosticLevelTest>();
builder.Services.AddDiagnosticLevelTest<BasicControlPlaneConfigurationDiagnosticLevelTest>();
builder.Services.AddDiagnosticLevelTest<CommonSecretsAvailabilityDiagnosticLevelTest>();

string studioConnectionString = await secretProvider.GetRequiredAsync("ConnectionStrings:Studio");

builder.Services.AddSingleton<NpgsqlDataSource>(services =>
{
    NpgsqlDataSourceBuilder source = new(studioConnectionString);
    source.UseLoggerFactory(services.GetRequiredService<ILoggerFactory>());
    return source.Build();
});
builder.Services.AddSingleton(services =>
    new StudioDatabase(services.GetRequiredService<NpgsqlDataSource>(), studioConnectionString));
builder.Services.AddCommonAccountSecurity(services => services.GetRequiredService<StudioDatabase>().OpenConnection(), "Aegis.Studio");
builder.Services.AddSingleton<StudioFeatureDatabase>();
builder.Services.AddSingleton<StudioMessagingDatabase>();

if (builder.Configuration.GetValue("AuthenticationPlugin:Enabled", true))
    AuthenticationPluginLoader.Register(builder.Services, builder.Configuration, builder.Environment.ContentRootPath);
var studioAuthentication = builder.Services.AddAuthentication(CookieAuthenticationDefaults.AuthenticationScheme).AddCookie(options => { options.Cookie.Name = "Aegis.Studio.Auth"; options.Cookie.HttpOnly = true; options.Cookie.SameSite = SameSiteMode.Strict; options.Cookie.SecurePolicy = builder.Environment.IsDevelopment() ? CookieSecurePolicy.SameAsRequest : CookieSecurePolicy.Always; options.LoginPath = "/login"; options.AccessDeniedPath = "/login"; options.ExpireTimeSpan = TimeSpan.FromHours(8); options.SlidingExpiration = true; options.Events.OnValidatePrincipal = StudioSignIn.ValidateCookieAsync; options.Events.OnRedirectToAccessDenied = StudioSignIn.RedirectAccessDeniedAsync; options.Events.OnRedirectToLogin = context => { if (context.Request.Path.StartsWithSegments("/api")) { context.Response.StatusCode = StatusCodes.Status401Unauthorized; return Task.CompletedTask; } context.Response.Redirect(context.RedirectUri); return Task.CompletedTask; }; });
if (builder.Configuration.GetValue("Authentication:Entra:Enabled", false))
{
    string tenant = Guid.Parse(builder.Configuration["Authentication:Entra:TenantId"] ?? "").ToString("D");
    string issuer = $"https://login.microsoftonline.com/{tenant}/v2.0";
    studioAuthentication.AddCommonOpenIdConnect(new CommonOpenIdConnectOptions(
        "StudioEntra", issuer, builder.Configuration["Authentication:Entra:ClientId"] ?? "",
        await secretProvider.GetRequiredAsync("Authentication:Entra:ClientSecret"), "/signin-entra",
        CookieAuthenticationDefaults.AuthenticationScheme,
        new Common.Security.Integration.ExternalIdentityRegistration("studio-entra", issuer, AuthenticationProviderKind.EntraId, [tenant])),
        async (context, identity) =>
        {
            if (StudioPreviewAccess.IsRetiredLogin(identity.LoginName))
            {
                context.Response.Redirect(StudioPreviewAccess.ComingSoonPath);
                context.HandleResponse();
                return;
            }
            try
            {
                var principal = await StudioSignIn.CreatePrincipalAsync(identity, context.HttpContext.RequestServices, context.HttpContext.RequestAborted);
                if (principal is null) context.Fail("This account has no approved Studio access.");
                else context.Principal = principal;
            }
            catch (IdentityEnrollmentRequiredException) { context.Fail("An administrator must approve the provider identity binding."); }
        });
}
builder.Services.AddAuthorization(options => { options.FallbackPolicy = new AuthorizationPolicyBuilder().RequireAuthenticatedUser().Build(); });
builder.Services.AddHealthChecks();

global::Common.Messaging.Hosting.ServiceCollectionExtensions
    .AddCommonMessagingSecrets(builder.Services);
global::Common.Messaging.Hosting.ServiceCollectionExtensions
    .AddCommonMessagingPostgreSqlDelivery(
        builder.Services,
        studioConnectionString,
        "aegis-studio");
bool graphEmailEnabled = builder.Configuration.GetValue("Messaging:MicrosoftGraph:Email:Enabled", false);
bool graphInboundEnabled = builder.Configuration.GetValue("Messaging:MicrosoftGraph:Email:InboundEnabled", false);
global::Common.Messaging.Channels.MicrosoftGraph.MicrosoftGraphEmailOptions graphOptions = new()
{
    TenantId = builder.Configuration["Messaging:MicrosoftGraph:TenantId"] ?? string.Empty,
    ClientId = builder.Configuration["Messaging:MicrosoftGraph:ClientId"] ?? string.Empty,
    SenderUpn = builder.Configuration["Messaging:MicrosoftGraph:Email:SenderUpn"] ?? string.Empty,
    ClientSecretName = builder.Configuration["Messaging:MicrosoftGraph:ClientSecretName"]
        ?? "messaging/msgraph/client-secret",
    SkipSenderRecipient = false,
    InboundEnabled = graphInboundEnabled,
    InboundPollSeconds = builder.Configuration.GetValue("Messaging:MicrosoftGraph:Email:InboundPollSeconds", 30),
    InboundPageSize = builder.Configuration.GetValue("Messaging:MicrosoftGraph:Email:InboundPageSize", 50)
};
global::Common.Messaging.Hosting.ChannelServiceCollectionExtensions
    .AddMicrosoftGraphMailbox(builder.Services, graphOptions);
if (graphEmailEnabled)
{
    global::Common.Messaging.Hosting.ChannelServiceCollectionExtensions
        .AddMicrosoftGraphEmailMessagingChannel(builder.Services, graphOptions);
}
var whatsAppSettings = StudioWhatsAppSettings.Load(builder.Configuration, builder.Environment);
builder.Services.AddSingleton(whatsAppSettings);
// Hosting Diagnostics includes the query string in its request-start event.
if (whatsAppSettings.Enabled)
    builder.Logging.AddFilter("Microsoft.AspNetCore.Hosting.Diagnostics", LogLevel.Warning);
builder.Services.AddSingleton<StudioWhatsAppInbound>();
builder.Services.AddSingleton<StudioWhatsAppConversations>();
builder.Services.AddSingleton<StudioWhatsAppBudget>();
builder.Services.AddSingleton<StudioWhatsAppAudio>();
builder.Services.AddSingleton<StudioWhatsAppMedia>();
builder.Services.AddHttpClient(StudioWhatsAppChannel.ClientName, client => client.Timeout = TimeSpan.FromSeconds(45))
    .RemoveAllLoggers()
    .ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false });
if (whatsAppSettings.Enabled)
{
    builder.Services.AddSingleton<StudioWhatsAppChannel>();
    builder.Services.AddSingleton<global::Common.Messaging.IExternalMessageChannel>(sp => sp.GetRequiredService<StudioWhatsAppChannel>());
    builder.Services.AddHostedService<StudioWhatsAppWorker>();
    if (!externalIntegrationsIsolated) builder.Services.AddHostedService<StudioWhatsAppPublicSiteWorker>();
}
global::Common.Messaging.Hosting.ServiceCollectionExtensions
    .AddCommonMessagingDiagnostics(builder.Services);
builder.Services.AddSingleton<WorkspaceStore>();
builder.Services.AddSingleton<WorkspaceAccessService>();
builder.Services.AddSingleton<JobAccessService>();
builder.Services.AddSingleton<StudioStore>();
builder.Services.AddSingleton<DemoSeedCoordinator>();
builder.Services.AddSingleton<BookingStore>();
builder.Services.AddSingleton<BookingApiAuthenticator>();
builder.Services.AddSingleton<UserProfileStore>();
builder.Services.AddSingleton<StudioInAppMessageStore>();
builder.Services.AddSingleton<StudioEmployeeDirectoryStore>();
builder.Services.AddSingleton<StudioMessageAttachmentStore>();
builder.Services.AddSingleton<StudioAddressBook>();
builder.Services.AddSingleton<StudioDeliveryPlanner>();
builder.Services.AddSingleton<StudioUnifiedMessaging>();
builder.Services.AddSingleton<StudioUnifiedInbox>();
builder.Services.AddSingleton<StudioUnifiedInbound>();
builder.Services.AddSingleton<StudioEmailRouting>();
builder.Services.AddHttpClient<StudioGraphSentMessageVerifier>();
builder.Services.AddHttpClient("StudioOutboundOAuth", client => client.Timeout = TimeSpan.FromSeconds(60));
builder.Services.AddSingleton<StudioDelegatedGraphSession>();
builder.Services.AddAntiforgery();
builder.Services.AddSingleton<StudioEmailIntake>();
builder.Services.AddSingleton<StudioSystemMessages>();
builder.Services.AddHostedService<SystemMessageBackfillWorker>();
var originalMailClient = builder.Services.AddHttpClient<StudioGraphOriginalMessage>();
if (externalIntegrationsIsolated && graphInboundEnabled)
    originalMailClient.ConfigureAdditionalHttpMessageHandlers((handlers, _) =>
    {
        // Only the inbound worker needs Graph transport for original message attachments.
        for (int index = handlers.Count - 1; index >= 0; index--)
            if (handlers[index] is ExternalIntegrationIsolationHandler) handlers.RemoveAt(index);
    });
builder.Services.AddSingleton<StudioInquiryAssociations>();
builder.Services.AddHttpClient<global::Common.Messaging.IEmailRecipientDirectory,global::Common.Messaging.Channels.MicrosoftGraph.MicrosoftGraphRecipientDirectory>();
builder.Services.AddSingleton<StudioRecipientResolver>();
builder.Services.AddSingleton<NotificationService>();
builder.Services.AddSingleton<Aegis.Studio.Web.Reminders.ClientReminderStore>();
builder.Services.AddHostedService<Aegis.Studio.Web.Reminders.ClientReminderWorker>();
builder.Services.AddSingleton<WorkspaceTimelineService>();
builder.Services.AddSingleton<JobEventNotifier>();
builder.Services.AddSingleton<ScheduleStore>();
builder.Services.AddSingleton<Aegis.Studio.Web.Workers.WorkerDirectory>();
builder.Services.AddSingleton<ProductionStore>();
builder.Services.AddSingleton<PerformanceMetricsStore>();
builder.Services.AddSingleton<WorkDayStore>();
if (!externalIntegrationsIsolated) builder.Services.AddHostedService<WorkDayApiExchangeWorker>();
builder.Services.AddSingleton<StudioPosStore>();
builder.Services.AddGalleryCommerce();
builder.Services.AddStudioPosHardening();
builder.Services.AddStudioBusinessCalendar(builder.Configuration, externalIntegrationsIsolated);
builder.Services.AddSingleton<AttachmentStore>();
builder.Services.AddSingleton<OutboundEmailStore>();
builder.Services.AddSingleton<UnroutedEmailStore>();
builder.Services.AddSingleton<GraphEmailDeltaStateStore>();
builder.Services.AddSingleton<IInboundEmailRouter, ConfiguredEmailRouter>();
if (graphInboundEnabled) builder.Services.AddHostedService<InboundEmailWorker>();
if (!externalIntegrationsIsolated || graphEmailEnabled || whatsAppSettings.Simulator is not null) builder.Services.AddHostedService<OutboundEmailWorker>();
if (!externalIntegrationsIsolated) builder.Services.AddHostedService<Aegis.Studio.Web.Intake.WebsiteIntakeWorker>();
if (!externalIntegrationsIsolated) builder.Services.AddHostedService<Aegis.Studio.Web.Intake.GalleryPushWorker>();
if (!externalIntegrationsIsolated) builder.Services.AddHostedService<Aegis.Studio.Web.Intake.GallerySelectionWorker>();
builder.Services.AddSingleton<Aegis.Studio.Web.Bookings.StudioPublicBookingCatalogStore>();
builder.Services.AddHostedService<Aegis.Studio.Web.Bookings.BookingPromotionCleanup>();
if (!externalIntegrationsIsolated) builder.Services.AddHostedService<Aegis.Studio.Web.Bookings.StudioPublicBookingCatalogPublisher>();
if (!externalIntegrationsIsolated) builder.Services.AddHostedService<NotificationDeliveryWorker>();
builder.Services.AddSingleton<WorkflowStore>();
if (!externalIntegrationsIsolated) builder.Services.AddHostedService<Aegis.Studio.Web.PublicApi.PublicWebhookWorker>();
builder.Services.AddHostedService<WorkflowMonitorWorker>();
if (!externalIntegrationsIsolated) builder.Services.AddHostedService<ConfigurationContractPublisher>();
builder.Services.AddSingleton<IClientGalleryPublisher,ManifestClientGalleryPublisher>();
builder.Services.AddHostedService<Aegis.Studio.Web.Media.MediaDerivativeWorker>();
builder.Services.AddSingleton<Aegis.Studio.Web.WorkDay.IWorkDaySchedulingService>(sp=>new Aegis.Studio.Web.WorkDay.WorkDaySchedulingService(sp.GetRequiredService<StudioDatabase>(),new PhotographerStore(sp.GetRequiredService<StudioDatabase>())));

if (externalIntegrationsIsolated && !graphEmailEnabled) ExternalIntegrationIsolation.PauseSharedDeliveryProcessor(builder.Services);
WebApplication app = builder.Build();
var forwardedHeadersOptions = new ForwardedHeadersOptions
{
    ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto | ForwardedHeaders.XForwardedHost
};
// Studio is bound to loopback in production and Nginx is the trusted local reverse proxy.
// Clear the framework defaults so the loopback proxy's forwarded headers are honored.
forwardedHeadersOptions.KnownIPNetworks.Clear();
forwardedHeadersOptions.KnownProxies.Clear();
app.UseForwardedHeaders(forwardedHeadersOptions);
app.MapDiagnosticLevelRuntime();
await app.Services.GetRequiredService<StudioDatabase>().InitializeAsync();
app.InitializeCommonAccounts();
await app.Services.GetRequiredService<StudioFeatureDatabase>().InitializeAsync();
await app.Services.GetRequiredService<StudioMessagingDatabase>().InitializeAsync();
Aegis.Studio.Web.Bookings.StudioPublicBookingCatalogStore publicBookingCatalog=app.Services.GetRequiredService<Aegis.Studio.Web.Bookings.StudioPublicBookingCatalogStore>();
publicBookingCatalog.EnsureSchema();
StudioOperationsEnhancements.EnsureSchema(
    app.Services.GetRequiredService<StudioDatabase>(),
    app.Services.GetRequiredService<WorkspaceStore>());


app.Use(async (context, next) =>
{
    bool api = context.Request.Path.StartsWithSegments("/api");
    bool publicApi = context.Request.Path.StartsWithSegments("/api/public/v1");
    try
    {
        await next();
        if (!api || context.Response.HasStarted || context.Response.ContentType is not null) return;
        if (publicApi)
        {
            if(context.Response.StatusCode==404)
                await context.Response.WriteAsJsonAsync(new Aegis.Studio.Web.PublicApi.PublicV1Error("not_found","Unknown V1 resource.",context.TraceIdentifier));
            return;
        }
        if (StudioError.ForStatus(context.Response.StatusCode) is { } problem)
            await problem.ExecuteAsync(context);
    }
    catch (Exception error) when (!context.Response.HasStarted && !context.RequestAborted.IsCancellationRequested)
    {
        context.Response.Clear();
        var problem = error switch
        {
            BadHttpRequestException => StudioError.Validation("Studio could not read this request. Check the required fields and submit again."),
            ArgumentException => StudioError.Validation("One or more request values are invalid. Check the fields and submit again."),
            UnauthorizedAccessException => StudioError.ForStatus(403)!,
            KeyNotFoundException => StudioError.ForStatus(404)!,
            Npgsql.PostgresException {SqlState:"55000"} => StudioError.Conflict(
                "This job is closed. Ask an Operations Manager to reopen it before editing its records.", "job_closed"),
            _ => StudioError.Unexpected(error)
        };
        if (publicApi)
        {
            app.Logger.LogError(error,"Studio public API request failed ReferenceId={ReferenceId}",context.TraceIdentifier);
            context.Response.StatusCode = problem.StatusCode == 500 ? 503 : problem.StatusCode;
            await context.Response.WriteAsJsonAsync(new Aegis.Studio.Web.PublicApi.PublicV1Error(
                "temporarily_unavailable","Studio could not finish the request. Use the reference when contacting support.",context.TraceIdentifier));
        }
        else await problem.ExecuteAsync(context);
    }
});
app.Use(async (context, next) =>
{
    bool status = context.Request.Path.StartsWithSegments("/api/admin/demo")
        || context.Request.Path.StartsWithSegments("/api/admin/connected-workflow/demo-data")
        || context.Request.Path.StartsWithSegments("/api/auth")
        || !context.Request.Path.StartsWithSegments("/api");
    if (status) { await next(); return; }
    using var operation = DemoMaintenance.TryEnterOperation(context.RequestServices.GetRequiredService<StudioDatabase>());
    if (operation is null)
    {
        context.Response.Headers.RetryAfter = "2";
        await new StudioError(503, "demo_maintenance", "warning",
            "Studio is rebuilding the demo data.", "Wait until the demo loader reports completion, then reopen the record.",
            Retryable: true).ExecuteAsync(context);
        return;
    }
    await next();
});
app.UseMiddleware<StorageFailureMiddleware>();
app.UseMiddleware<TodayStartupTimingMiddleware>();
app.UseAuthentication();
app.UseCommonAccountEnforcement("/login", StudioAccessPresentation.PendingPaths(app.Environment.WebRootPath));
app.UseRateLimiter();
app.UseMiddleware<WorkDayDeviceTokenMiddleware>();
app.Use(StudioPreviewAccess.GuardAsync);
app.Use(async (context, next) => { bool document = context.Request.Path == "/" || context.Request.Path.Equals("/index.html", StringComparison.OrdinalIgnoreCase); if (document && context.User.Identity?.IsAuthenticated != true) { context.Response.Redirect("/login"); return; } await next(); });
app.UseAuthorization();
app.UseStaticFiles(new StaticFileOptions
{
    OnPrepareResponse = context =>
    {
        string extension = Path.GetExtension(context.File.Name);
        if (extension is ".html" or ".js" or ".css")
            context.Context.Response.Headers.CacheControl = "no-cache";
    }
});
app.MapGet("/login", (IWebHostEnvironment e) => Results.File(Path.Combine(e.WebRootPath, "login.html"), "text/html; charset=utf-8")).AllowAnonymous();
app.MapGet("/login.js", (IWebHostEnvironment e) => Results.File(Path.Combine(e.WebRootPath, "login.js"), "application/javascript; charset=utf-8")).AllowAnonymous();
 // Explicitly allow only the login artwork needed before sign-in.
 // Keep the authorization fallback in place for every other static asset and API.
app.MapGet("/assets/studio-login-logo.png", (IWebHostEnvironment e) =>
    Results.File(Path.Combine(e.WebRootPath, "assets", "studio-login-logo.png"), "image/png")).AllowAnonymous();
app.MapGet("/assets/bryan-studios-logo.png", (IWebHostEnvironment e) =>
    Results.File(Path.Combine(e.WebRootPath, "assets", "bryan-studios-logo.png"), "image/png")).AllowAnonymous();
app.MapGet("/assets/aegis-studio-login.png", (IWebHostEnvironment e) =>
    Results.File(Path.Combine(e.WebRootPath, "assets", "aegis-studio-login.png"), "image/png")).AllowAnonymous();
app.MapGet("/assets/aegis-studio-login-background.png", (IWebHostEnvironment e) =>
    Results.File(Path.Combine(e.WebRootPath, "assets", "aegis-studio-login-background.png"), "image/png")).AllowAnonymous();
app.MapGet("/", (HttpContext context,IWebHostEnvironment e) => { context.Response.Headers.CacheControl = "no-cache"; return Results.File(Path.Combine(e.WebRootPath, "index.html"), "text/html; charset=utf-8"); }).RequireAuthorization();
app.MapStudioAuthentication();
app.MapStudioOutboundMailbox();
app.MapStudioUserProfiles();
app.MapStudioNotifications();
app.MapStudioToday();
app.MapStudioInAppMessaging();
app.MapStudioMessageAttachments();
app.MapStudioOperationsEnhancements();
app.MapStudioScheduling();
app.MapStudioPublicBookingCatalog();
app.MapStudioProduction();
app.MapWorkspaceAccess();
app.MapStudioEmployeeDirectory();
app.MapStudioDemoData();
StudioVersionSchema.EnsureCreated(app.Services.GetRequiredService<StudioDatabase>());
new WorkspaceJobStore(app.Services.GetRequiredService<StudioDatabase>()).EnsureSchema();
app.MapWorkspaceJobs();
app.MapMediaProduction();
WorkDayStore workDayStore=app.Services.GetRequiredService<WorkDayStore>();
workDayStore.EnsureSchema();
int workDayLocationRetentionDays=Math.Clamp(app.Configuration.GetValue<int?>("WorkDay:LocationRetentionDays")??30,1,3650);
if (!externalIntegrationsIsolated) workDayStore.ApplyLocationRetention(TimeSpan.FromDays(workDayLocationRetentionDays));
app.MapMediaBulkSelection();
app.MapProductionItems();
app.MapProductionOrders();
app.MapCommercialProduction();
app.MapStudioPricing();
app.MapFinancialReports();
app.MapJobWorkflowGraphs();
app.MapFrontDeskPosLaunch();
app.MapJobLifecycle();
new FrontDeskBookingRequestStore(app.Services.GetRequiredService<StudioDatabase>()).EnsureSchema();
Aegis.Studio.Web.Scheduling.ExternalBookingResourceHolds.EnsureSchema(app.Services.GetRequiredService<StudioDatabase>());
Aegis.Studio.Web.Scheduling.ExternalBookingResourceHolds.MapAdminEndpoints(app);
Aegis.Studio.Web.Workflow.WorkflowSchema.Ensure(app.Services.GetRequiredService<StudioDatabase>());
app.MapFrontDeskBookingRequests();
app.MapFrontDeskClientGalleries();
app.MapConnectedWorkflow();
Aegis.Studio.Web.Finance.FinanceReleaseStore.MapStudioFinance(app);
app.MapStudioClients();
app.MapStudioUnifiedMessaging();
StudioWhatsAppWebhook.Map(app);
StudioWhatsAppConversations.Map(app);
StudioWhatsAppSimulator.Map(app);
app.MapStudioEmailAssociations();
new FrontDeskIntakeStore(app.Services.GetRequiredService<StudioDatabase>()).EnsureSchema();
app.MapStudioFulfillment();
Aegis.Studio.Web.Reminders.ClientReminderEndpoints.MapClientReminders(app);
Aegis.Studio.Web.Intake.IntakeSchema.Ensure(app.Services.GetRequiredService<StudioDatabase>());
Aegis.Studio.Web.Intake.IntakeRosterStore.Map(app);
Aegis.Studio.Web.SessionPlanning.PlanTemplateEndpoints.MapPlanTemplates(app);
Aegis.Studio.Web.Intake.SubjectMessages.Map(app);
app.MapStudioQuotes();
app.MapStudioQuotations();
Aegis.Studio.Web.Crm.CrmEndpoints.MapStudioCrm(app);
Aegis.Studio.Web.Crm.CrmAutomationEndpoints.MapStudioCrmAutomations(app);
app.MapStudioNextActions();
app.MapJobAccess();
app.MapStudioServiceStatus();
app.MapJobWorkspaceParticipation();
app.MapAegisHealth(
    "Aegis.Studio",
    async (services, ct) =>
    {
        var report = await services
            .GetRequiredService<Microsoft.Extensions.Diagnostics.HealthChecks.HealthCheckService>()
            .CheckHealthAsync(ct);
        return report.Status switch
        {
            Microsoft.Extensions.Diagnostics.HealthChecks.HealthStatus.Healthy =>
                AegisHealthAssessment.Healthy("Studio health checks are healthy."),
            Microsoft.Extensions.Diagnostics.HealthChecks.HealthStatus.Degraded =>
                AegisHealthAssessment.Degraded("Studio health checks are degraded."),
            _ => AegisHealthAssessment.Unhealthy("Studio health checks are unhealthy.")
        };
    })
    .AllowAnonymous();
app.MapStudioEngineeringDiagnostics();
app.MapStudioPosHardening();
app.MapStudioBusinessCalendar();
app.MapStudioGalleries();
app.MapClientGalleryLinkAdmin();
Aegis.Studio.Web.PublicApi.PublicV1Endpoints.MapPublicV1(app);
Aegis.Studio.Web.PublicApi.PublicWebhookWorker.EnsureSchema(app.Services.GetRequiredService<StudioDatabase>());

app.MapGet("/api/email/status", async (global::Common.Messaging.Channels.MicrosoftGraph.MicrosoftGraphMailboxClient client, global::Common.Messaging.Channels.MicrosoftGraph.MicrosoftGraphEmailOptions options, UnroutedEmailStore unrouted, CancellationToken cancellationToken) =>
{
    string? slackWebhook = await secretProvider.GetAsync("Notifications:SlackWebhookUrl", cancellationToken);
    string? teamsWebhook = await secretProvider.GetAsync("Notifications:TeamsWebhookUrl", cancellationToken);
    return Results.Ok(new
    {
        enabled = options.InboundEnabled,
        configured = client.IsConfigured,
        collectionMailbox = options.SenderUpn,
        pollSeconds = (int)client.PollInterval.TotalSeconds,
        mode = client.IsConfigured ? "Microsoft Graph" : "Microsoft Graph - waiting for client secret",
        slackConfigured = !string.IsNullOrWhiteSpace(slackWebhook),
        teamsConfigured = !string.IsNullOrWhiteSpace(teamsWebhook),
        unroutedCount = unrouted.GetOpen().Count
    });
});
app.MapGet("/api/booking-security/status", (BookingApiAuthenticator authentication) => Results.Ok(authentication.GetStatus())).RequireAuthorization();

app.MapGet("/api/workspaces", (ClaimsPrincipal user, StudioStore store, WorkspaceAccessService access) =>
{
    HashSet<Guid> allowed = access.GetAccessibleWorkspaceIds(user).ToHashSet();
    return Results.Ok(store.GetWorkspaces().Where(x => allowed.Contains(x.Id)));
});
app.MapGet("/api/workspaces/{id:guid}/timeline", (Guid id, int? count, ClaimsPrincipal user, WorkspaceAccessService access, WorkspaceTimelineService timeline) =>
{
    if (!access.HasPermission(user, id, "View")) return Results.Forbid();
    return Results.Ok(timeline.GetForWorkspace(id, count ?? 200));
});
RouteGroupBuilder workspaceAdmin = app.MapGroup("/api/admin/workspaces").RequireAuthorization(new AuthorizeAttribute { Roles = "Administrator" });
workspaceAdmin.MapGet("/", (WorkspaceStore store) => Results.Ok(store.GetAll(true)));
workspaceAdmin.MapPost("/", (SaveWorkspaceRequest request, WorkspaceStore store) => string.IsNullOrWhiteSpace(request.Name) ? Results.BadRequest(new { error = "Workspace name is required." }) : Results.Created("/api/admin/workspaces", store.Create(request)));
workspaceAdmin.MapPut("/{id:guid}", (Guid id, SaveWorkspaceRequest request, WorkspaceStore store) => { try { return Results.Ok(store.Update(id, request)); } catch (KeyNotFoundException) { return Results.NotFound(); } });

app.MapGet("/api/conversations", (Guid? workspaceId, ClaimsPrincipal user, StudioStore store, WorkspaceAccessService access) =>
{
    if (workspaceId.HasValue && !access.HasPermission(user, workspaceId.Value, "View")) return Results.Forbid();
    HashSet<Guid> allowed = access.GetAccessibleWorkspaceIds(user).ToHashSet();
    return Results.Ok(store.GetConversations(workspaceId).Where(x => allowed.Contains(x.WorkspaceId)));
});
app.MapGet("/api/conversations/{id:guid}", (Guid id, ClaimsPrincipal user, StudioStore store, WorkspaceAccessService workspaceAccess, JobAccessService jobAccess) =>
{
    StudioConversation? value = store.GetConversation(id);
    if (value is null) return Results.NotFound();
    bool allowed = value.Channel == "WhatsApp" && value.JobId is Guid whatsappJob
        ? jobAccess.HasPermission(user, whatsappJob, "ViewConversation")
        : workspaceAccess.HasPermission(user, value.WorkspaceId, "View") || (value.JobId.HasValue && jobAccess.HasPermission(user, value.JobId.Value, "ViewConversation"));
    return allowed ? Results.Ok(store.WithMessagePresentation(value)) : Results.Forbid();
});
app.MapGet("/api/jobs/{id:guid}/conversation-links", (Guid id, ClaimsPrincipal user, StudioStore store, JobAccessService access) =>
    access.HasPermission(user, id, "ViewConversation") ? Results.Ok(store.GetJobConversationIds(id)) : Results.Forbid());
app.MapPost("/api/interactions", (IncomingInteractionRequest request, ClaimsPrincipal user, StudioStore store, NotificationService notifications, WorkspaceAccessService access) =>
{
    if (request.WorkspaceId.HasValue && !access.HasPermission(user, request.WorkspaceId.Value, "ReplyRequester")) return Results.Forbid();
    if (string.IsNullOrWhiteSpace(request.ContactName) || string.IsNullOrWhiteSpace(request.ContactAddress) || string.IsNullOrWhiteSpace(request.Subject) || string.IsNullOrWhiteSpace(request.Body)) return Results.BadRequest(new { error = "Contact, address, subject and message are required." });
    try { StudioConversation conversation = store.ReceiveInteraction(request); notifications.PublishToAll("WorkspaceMessage", $"New request: {conversation.Subject}", $"{conversation.ContactName} sent a new {conversation.Channel} request.", "Conversation", conversation.Id.ToString("D")); return Results.Created("/api/conversations", conversation); }
    catch (InvalidOperationException ex) { return Results.BadRequest(new { error = ex.Message }); }
});
app.MapPost("/api/email/inbound", async (InboundEmail email, StudioEmailIntake intake, CancellationToken token) =>
{
    try
    {
        var result=await intake.ReceiveAsync(email,token);
        return result.Routed ? Results.Ok(result) : Results.UnprocessableEntity(result);
    }
    catch(InvalidOperationException ex){return Results.BadRequest(new{error=ex.Message});}
}).RequireAuthorization(new AuthorizeAttribute { Roles = "Administrator" });
app.MapGet("/api/email/unrouted", (UnroutedEmailStore store) => Results.Ok(store.GetOpen())).RequireAuthorization(new AuthorizeAttribute { Roles = "Administrator" });
app.MapGet("/api/email/outbox", (ClaimsPrincipal user, OutboundEmailStore outbox, StudioStore store, WorkspaceAccessService access) =>
    Results.Ok(outbox.GetPending().Where(e => e.StudioMessageId is null && store.GetConversation(e.ConversationId) is { } c && access.HasPermission(user,c.WorkspaceId,"View"))));
app.MapGet("/api/email/audit", (int? count, ClaimsPrincipal user, OutboundEmailStore store, WorkspaceAccessService access) =>
{
    IReadOnlyList<Guid> workspaceIds = access.GetAccessibleWorkspaceIds(user);
    return Results.Ok(store.GetRecentAudit(workspaceIds, count ?? 200));
}).RequireAuthorization();
app.MapGet("/api/conversations/{id:guid}/sending-identities", (Guid id, ClaimsPrincipal user, StudioStore store, WorkspaceAccessService workspaceAccess, JobAccessService jobAccess, WorkspaceStore workspaces, UserProfileStore profiles, IConfiguration configuration) =>
{
    StudioConversation? conversation = store.GetConversation(id);
    if (conversation is null) return Results.NotFound();

    bool allowed = workspaceAccess.HasPermission(user, conversation.WorkspaceId, "View") ||
        (conversation.JobId.HasValue && jobAccess.HasPermission(user, conversation.JobId.Value, "ViewConversation"));
    if (!allowed) return Results.Forbid();

    StudioWorkspaceDefinition workspace = workspaces.Get(conversation.WorkspaceId)
        ?? throw new InvalidOperationException("The conversation workspace no longer exists.");

    var identities = new List<object>();
    if (!string.IsNullOrWhiteSpace(workspace.EmailAddress))
    {
        identities.Add(new
        {
            type = "Workspace",
            label = $"Workspace — {workspace.EmailAddress}",
            fromAddress = workspace.EmailAddress,
            isDefault = true
        });
    }

    StudioUserProfile profile = profiles.GetOrCreate(user);
    bool canSendAsSelf = workspaceAccess.HasPermission(user, conversation.WorkspaceId, "SendAsSelf");
    string[] allowedDomains = configuration.GetSection("Messaging:AllowedPersonalSenderDomains").Get<string[]>() ?? [];

    if (canSendAsSelf && !string.IsNullOrWhiteSpace(profile.Email))
    {
        try
        {
            StudioSendingIdentity self = StudioSendingIdentityResolver.Resolve(
                "Self",
                workspace.EmailAddress ?? string.Empty,
                profile.UserName,
                profile.Email,
                true,
                allowedDomains);

            identities.Add(new
            {
                type = "Self",
                label = $"Myself — {self.FromAddress}",
                fromAddress = self.FromAddress,
                isDefault = false
            });
        }
        catch (InvalidOperationException)
        {
            // Fail closed: invalid/unapproved personal identities are simply not offered.
        }
    }

    return Results.Ok(new
    {
        defaultIdentity = "Workspace",
        canSendAsSelf,
        canReply = workspaceAccess.HasPermission(user, conversation.WorkspaceId, "ReplyRequester") ||
            (conversation.JobId.HasValue && jobAccess.HasPermission(user, conversation.JobId.Value, "ReplyRequester")),
        canAttach = workspaceAccess.HasPermission(user, conversation.WorkspaceId, "AddAttachments") ||
            (conversation.JobId.HasValue && jobAccess.HasPermission(user, conversation.JobId.Value, "AddAttachments")),
        identities
    });
}).RequireAuthorization();

app.MapPost("/api/conversations/{id:guid}/messages", (Guid id, AddMessageRequest request, ClaimsPrincipal user, StudioStore store, OutboundEmailStore outbox, NotificationService notifications, WorkspaceAccessService workspaceAccess, JobAccessService jobAccess, WorkspaceStore workspaces, UserProfileStore profiles, IConfiguration configuration, StudioOperationsFlowPublisher operationsFlows, StudioDatabase database, StudioWhatsAppConversations whatsApp) =>
{
    StudioConversation? current = store.GetConversation(id); if (current is null) return Results.NotFound();
    if (!request.IsInternal && current.Channel == "WhatsApp")
        return whatsApp.Queue(current, request, user);
    bool allowed = current.Channel == "WhatsApp" && current.JobId is Guid whatsappJob
        ? jobAccess.HasPermission(user, whatsappJob, "ReplyRequester")
        : workspaceAccess.HasPermission(user, current.WorkspaceId, "ReplyRequester") || (current.JobId.HasValue && jobAccess.HasPermission(user, current.JobId.Value, "ReplyRequester"));
    if (!allowed) return Results.Forbid();
    if (string.IsNullOrWhiteSpace(request.Body)) return Results.BadRequest(new { error = "Message body is required." });
    if(!request.IsInternal)
    {
        using var c=database.OpenConnection();using var q=new NpgsqlCommand("select client_id from studio_conversations where id=$1",c);q.Parameters.AddWithValue(id);
        if(q.ExecuteScalar() is Guid clientId)
        {
            try { new Aegis.Studio.Web.Crm.CrmAccess(database,user).Client(clientId,Aegis.Studio.Web.Crm.CrmPermissions.Send); }
            catch(UnauthorizedAccessException){return Results.Forbid();}catch(KeyNotFoundException){return Results.NotFound();}
        }
    }
    StudioSendingIdentity? sendingIdentity = null;
    bool externalEmailReply = !request.IsInternal && string.Equals(current.Channel, "Email", StringComparison.OrdinalIgnoreCase);
    if (externalEmailReply)
    {
        operationsFlows.TryEnqueueOutbound(id.ToString("D"), "User", businessId: id.ToString("D"));
        StudioWorkspaceDefinition workspace = workspaces.Get(current.WorkspaceId)
            ?? throw new InvalidOperationException("The conversation workspace no longer exists.");
        StudioUserProfile profile = profiles.GetOrCreate(user);
        bool canSendAsSelf = workspaceAccess.HasPermission(user, current.WorkspaceId, "SendAsSelf");
        string[] allowedDomains = configuration
            .GetSection("Messaging:AllowedPersonalSenderDomains")
            .Get<string[]>() ?? [];

        try
        {
            sendingIdentity = StudioSendingIdentityResolver.Resolve(
                request.SendingIdentity,
                workspace.EmailAddress ?? string.Empty,
                profile.UserName,
                profile.Email,
                canSendAsSelf,
                allowedDomains);
            operationsFlows.TryEnqueueOutbound(
                id.ToString("D"),
                "SendingIdentity",
                businessId: id.ToString("D"));
        }
        catch (UnauthorizedAccessException)
        {
            return Results.Forbid();
        }
        catch (InvalidOperationException exception)
        {
            return Results.BadRequest(new { error = exception.Message });
        }
    }

    StudioConversation updated = store.AddMessage(id, request, user);
    OutboundEmail? email = externalEmailReply
        ? outbox.Queue(updated, request.Body, sendingIdentity)
        : null;
    string correlationId = id.ToString("D");
    if (externalEmailReply)
        operationsFlows.TryEnqueueOutbound(correlationId, "Message", businessId: email?.Id.ToString("D"));
    if (request.IsInternal) notifications.PublishToAll("Mention", $"Internal note: {updated.Subject}", request.Body, "Conversation", id.ToString("D"));
    string messageAuthor = user.FindFirstValue("login_name") ?? user.FindFirstValue(ClaimTypes.NameIdentifier) ?? user.Identity?.Name ?? "unknown";
    StudioMessage? createdMessage = updated.Messages
        .Where(x => string.Equals(x.AuthorUserName, messageAuthor, StringComparison.OrdinalIgnoreCase) && string.Equals(x.Body, request.Body.Trim(), StringComparison.Ordinal))
        .OrderByDescending(x => x.CreatedAt)
        .FirstOrDefault();
    return Results.Ok(new
    {
        conversation = updated,
        messageId = createdMessage?.Id,
        outboundEmail = email,
        sendingIdentity = email is null ? null : new
        {
            type = email.SendingIdentityType,
            fromAddress = email.FromAddress,
            actualUser = email.SentByUserName
        }
    });
});
app.MapPost("/api/conversations/{id:guid}/jobs", (Guid id, CreateJobRequest request, ClaimsPrincipal user, StudioStore store, WorkspaceAccessService access, StudioOperationsFlowPublisher flows, StudioDatabase database) =>
{
    StudioConversation? conversation = store.GetConversation(id);
    if (conversation is null) return Results.NotFound();
    if (!access.HasPermission(user, conversation.WorkspaceId, "CreateJob")) return Results.Forbid();
    if (string.IsNullOrWhiteSpace(request.Title)) return Results.BadRequest(new { error = "Job title is required." });
    if(new FrontDeskBookingRequestStore(database).HasPendingConversation(id)) return Results.Conflict(new { error = "This enquiry has a pending FrontDesk booking request. Record its required deposit through FrontDesk to create the job." });
    StudioJob job=store.CreateJob(id, request);
    flows.TryEnqueueJobFlow(job.Id.ToString("D"),"Created",job.Id.ToString("D"),$"Job created in workspace {job.WorkspaceId:D}.");
    return Results.Ok(job);
});
app.MapGet("/api/jobs", (ClaimsPrincipal user, StudioStore store, JobAccessService access) =>
{
    var permissions=access.GetPermissionMap(user);
    return Results.Ok(store.GetJobs(permissions.Where(p=>p.Value.AccessJob).Select(p=>p.Key).ToArray()).Select(j=>permissions[j.Id].ViewFinancials?j:j with{FinancialEvents=[]}));
});
app.MapGet("/api/jobs/{id:guid}", (Guid id, ClaimsPrincipal user, StudioStore store, JobAccessService access) =>
{
    if (!access.HasPermission(user, id, "ViewJob")) return Results.Forbid();
    return store.GetJob(id) is StudioJob job ? Results.Ok(access.HasPermission(user,id,"ViewFinancials")?job:job with{FinancialEvents=[]}) : Results.NotFound();
});
app.MapGet("/api/jobs/{id:guid}/timeline", (Guid id, int? count, ClaimsPrincipal user, StudioStore store, JobAccessService access, WorkspaceTimelineService timeline) =>
{
    if (store.GetJob(id) is null) return Results.NotFound();
    if (!access.HasPermission(user, id, "ViewJob")) return Results.Forbid();
    return Results.Ok(timeline.GetForJob(id, count ?? 200));
});
app.MapPut("/api/jobs/{id:guid}", (Guid id, UpdateJobRequest request, ClaimsPrincipal user, StudioStore store, JobAccessService access) =>
    WorkflowEndpoints.Run(()=>
    {
        if (!access.HasPermission(user,id,"EditJob")) return Results.Forbid();
        return Results.Ok(store.UpdateJob(id,request));
    }));

// Pipeline cards open the Job action panel. Workspace transfer uses the same versioned command.
app.MapPost("/api/jobs/{id:guid}/pipeline-transition", (Guid id, PipelineJobTransitionRequest request, ClaimsPrincipal user, WorkflowStore workflow) =>
    WorkflowEndpoints.Run(()=>
    {
        if(!string.IsNullOrWhiteSpace(request.Status)) return Results.BadRequest(new{error="Open the Job and use its workflow action to change stages."});
        return Results.Ok(workflow.Execute(id,new WorkflowCommand("transfer",request.ExpectedRevision,request.OperationId,Reason:request.Reason,WorkspaceId:request.WorkspaceId),user));
    }));

app.MapGet("/api/bookings", (BookingStore store) => Results.Ok(store.GetAll()));
app.MapGet("/api/bookings/{id:guid}", (Guid id, HttpContext context, BookingStore store, BookingApiAuthenticator security) => { if (!security.IsAuthorized(context)) return Results.Unauthorized(); return store.Get(id) is Booking booking ? Results.Ok(new { booking, payments = store.GetPayments(id) }) : Results.NotFound(); }).AllowAnonymous();
// Website intake joins the same pending booking/deposit flow as FrontDesk.
app.MapPost("/api/bookings", PublicBookingEndpoints.Create).AllowAnonymous();
app.MapPost("/api/public/booking-requests", PublicBookingEndpoints.Create).AllowAnonymous();
app.MapPost("/api/public/booking-requests/{id:guid}/payment-confirmations", PublicBookingEndpoints.RecordDeposit).AllowAnonymous();
app.MapGet("/api/public/booking-requests/{id:guid}", (Guid id,HttpContext context,BookingApiAuthenticator security,StudioDatabase database)=>
{
    if(!security.IsAuthorized(context))return Results.Unauthorized();
    var pending=new FrontDeskBookingRequestStore(database).GetAll().FirstOrDefault(x=>x.Id==id);
    return pending is null?Results.NotFound():Results.Ok(new{pending.Id,pending.Status,pending.JobId,pending.RecordedDeposit,pending.Request.RequiredDeposit});
}).AllowAnonymous();
app.MapPut("/api/bookings/{id:guid}/status", (Guid id, UpdateBookingStatusRequest request, BookingStore store, NotificationService notifications) =>
{
    if (store.Get(id) is null) return Results.NotFound(); Booking booking = store.UpdateStatus(id, request.Status); notifications.PublishToAll("BookingChanged", $"Booking status: {booking.SessionType}", $"Booking for {booking.ClientName} is now {booking.Status}.", "Booking", id.ToString("D")); return Results.Ok(booking);
});
app.MapPost("/api/bookings/{id:guid}/payment-confirmations", PublicBookingEndpoints.RecordBookingPayment).AllowAnonymous();

app.MapGet("/api/jobs/{jobId:guid}/pos/sales", (Guid jobId, ClaimsPrincipal user, StudioStore studio, StudioPosStore pos, JobAccessService access) =>
{
    if (studio.GetJob(jobId) is null) return Results.NotFound();
    if (!access.HasPermission(user, jobId, "ViewPosTransactions")) return Results.Forbid();
    return Results.Ok(pos.GetForJob(jobId));
});
app.MapPost("/api/jobs/{jobId:guid}/pos/sales", (Guid jobId, CreateStudioSaleRequest request, ClaimsPrincipal user, HttpContext context, StudioStore studio, StudioPosStore pos, JobAccessService access, StudioDatabase db) =>
{
    if (studio.GetJob(jobId) is null) return Results.NotFound();
    if (!access.HasPermission(user, jobId, "UsePos")) return Results.Forbid();
    return CreatePosSale(jobId, request, context, studio, pos, db);
});
app.MapPost("/api/pos/sales", (CreateStudioSaleRequest request, HttpContext context, StudioStore studio, StudioPosStore pos, StudioDatabase db) =>
    CreatePosSale(null, request, context, studio, pos, db)).RequireAuthorization();

static IResult CreatePosSale(Guid? jobId, CreateStudioSaleRequest request, HttpContext context, StudioStore studio, StudioPosStore pos, StudioDatabase db)
{
    if (context.Items[typeof(PosLaunch)] is not PosLaunch launch || launch.JobId != jobId)
        return Results.Forbid();
    if (request.ApplyToJobBalance != (launch.Action == "TakePayment"))
        return Results.BadRequest(new { error = "Use the requested Front Desk financial operation." });
    if (request.Lines is null || request.Lines.Count == 0 || request.Lines.Any(x => string.IsNullOrWhiteSpace(x.Description) || x.UnitPrice < 0m || x.Quantity <= 0))
        return Results.BadRequest(new { error = "At least one valid sale line is required." });
    if (jobId is null && request.ClientRequestId is null)
        return Results.BadRequest(new { error = "A checkout request ID is required." });
    return PricingEndpoints.Run(() =>
    {
        var user = context.User;
        Sale sale = pos.Create(jobId, request, studio, launch.Actor,
            FinancialPermissions.Has(db, user, FinancialPermissions.OverridePricing) ||
                user.IsInRole(StudioRoleNames.OperationsManager), launch.Token,
            FinancialPermissions.Has(db, user, FinancialPermissions.ApplyDiscounts));
        return Results.Created($"/api/pos/sales/{sale.Id}", sale);
    });
}
app.MapGet("/api/pos/sales/{saleId:guid}", (Guid saleId, StudioPosStore pos) => pos.Get(saleId) is Sale sale ? Results.Ok(sale) : Results.NotFound());
app.MapPost("/api/pos/sales/{saleId:guid}/complete",
    (Guid saleId, CompleteStudioSaleRequest request, ClaimsPrincipal user, StudioPosStore pos, StudioDatabase database) =>
        RegisterEndpoints.CanOperate(user, database)
            ? RegisterEndpoints.Run(() => Results.Ok(pos.Complete(saleId, request, WorkflowStore.Name(user))))
            : Results.Forbid()).RequireAuthorization();
app.MapPost("/api/pos/sales/{saleId:guid}/void", (Guid saleId, VoidStudioSaleRequest request, HttpContext context, StudioStore studio, StudioPosStore pos, ClaimsPrincipal user, JobAccessService access) =>
{
    Sale? sale = pos.Get(saleId); if (sale is null) return Results.NotFound();
    if (StudioPosStore.GetJobId(sale) is Guid jobId && !access.HasPermission(user, jobId, "RefundVoidPos")) return Results.Forbid();
    if (string.IsNullOrWhiteSpace(request.Reason)) return Results.BadRequest(new { error = "Void reason is required." });
    return RegisterEndpoints.Run(() => Results.Ok(pos.Void(saleId, context.User.Identity?.Name ?? "Studio", request.Reason)));
});
app.MapPost("/api/pos/sales/{saleId:guid}/refunds", (Guid saleId, RefundStudioSaleRequest request, ClaimsPrincipal user, StudioPosStore pos, StudioDatabase database) =>
    RegisterEndpoints.CanOperate(user, database)
        ? RegisterEndpoints.Run(() => Results.Ok(pos.RequestRefund(saleId, request, WorkflowStore.Name(user))))
        : Results.Forbid()).RequireAuthorization();
app.MapGet("/api/pos/device-agent", (IConfiguration configuration) => Results.Ok(new { baseUrl = configuration["PosDeviceAgent:BaseUrl"] ?? "https://localhost:7399" }));

app.MapGet("/api/conversations/{id:guid}/attachments", (Guid id, ClaimsPrincipal user, StudioStore store, AttachmentStore attachments, WorkspaceAccessService workspaceAccess, JobAccessService jobAccess) =>
{
    StudioConversation? conversation = store.GetConversation(id); if (conversation is null) return Results.NotFound();
    bool allowed = workspaceAccess.HasPermission(user, conversation.WorkspaceId, "ViewAttachments") || (conversation.JobId.HasValue && jobAccess.HasPermission(user, conversation.JobId.Value, "ViewAttachments"));
    return allowed ? Results.Ok(attachments.GetForConversation(id, includeMessageLinks: true)) : Results.Forbid();
});
app.MapPost("/api/conversations/{id:guid}/attachments", async (Guid id, IFormFile file, string? visibility, ClaimsPrincipal user, StudioStore store, AttachmentStore attachments, WorkspaceAccessService workspaceAccess, JobAccessService jobAccess, StudioOperationsFlowPublisher operationsFlows, CancellationToken token) =>
{
    StudioConversation? conversation = store.GetConversation(id); if (conversation is null) return Results.NotFound();
    bool allowed = workspaceAccess.HasPermission(user, conversation.WorkspaceId, "AddAttachments") || (conversation.JobId.HasValue && jobAccess.HasPermission(user, conversation.JobId.Value, "AddAttachments"));
    if (!allowed) return Results.Forbid();
    try
    {
        string correlationId = id.ToString("D");
        operationsFlows.TryEnqueueAttachment(correlationId, "Received", businessId: id.ToString("D"));
        StudioAttachment attachment = await attachments.AddAsync(
            id,
            file,
            visibility ?? "External",
            user.Identity?.Name ?? "Unknown",
            token,
            correlationId);
        operationsFlows.TryEnqueueAttachment(correlationId, "Storage", businessId: attachment.Id.ToString("D"));
        operationsFlows.TryEnqueueAttachment(correlationId, "Metadata", businessId: attachment.Id.ToString("D"));
        operationsFlows.TryEnqueueAttachment(correlationId, "Workspace", businessId: attachment.Id.ToString("D"));
        return Results.Created($"/api/attachments/{attachment.Id}", attachment);
    }
    catch (Exception exception) when (exception is InvalidOperationException or Common.Storage.StorageException)
    {
        operationsFlows.TryEnqueueAttachment(id.ToString("D"), "Storage", businessId: id.ToString("D"), detail: $"Attachment persistence failed ({exception.GetType().Name}).", failed: true);
        throw;
    }
}).DisableAntiforgery();
app.MapGet("/api/attachments/{id:guid}", (Guid id, bool? inline, ClaimsPrincipal user, AttachmentStore attachments, StudioStore store, WorkspaceAccessService workspaceAccess, JobAccessService jobAccess) =>
{
    StudioAttachment? attachment = attachments.Get(id); if (attachment is null) return Results.NotFound();
    StudioConversation? conversation = store.GetConversation(attachment.ConversationId); if (conversation is null) return Results.NotFound();
    bool allowed = workspaceAccess.HasPermission(user, conversation.WorkspaceId, "ViewAttachments") || (conversation.JobId.HasValue && jobAccess.HasPermission(user, conversation.JobId.Value, "ViewAttachments"));
    if (!allowed) return Results.Forbid();
    string path = attachments.GetPhysicalPath(attachment);
    bool playable = WhatsAppInlineAllowed(attachment.ContentType);
    return File.Exists(path) ? Results.File(path, attachment.ContentType, inline == true && playable ? null : attachment.FileName,
        enableRangeProcessing: true) : Results.NotFound();

    static bool WhatsAppInlineAllowed(string mime) => mime is "audio/mpeg" or "audio/ogg" or "audio/mp4" or "audio/aac" or "video/mp4" or "image/jpeg" or "image/png";
});

app.MapGet("/api/accounts/summary", (StudioStore store) => Results.Ok(store.GetAccountsSummary()));
app.MapGet("/api/admin/job-roles", (ClaimsPrincipal user, [Microsoft.AspNetCore.Mvc.FromServices] Aegis.Studio.Web.Workers.WorkerDirectory workers) =>
{
    if (!user.IsInRole("Administrator")) return Results.Forbid();
    return Results.Ok(workers.GetTypes(includeInactive: true));
}).RequireAuthorization();
app.MapGet("/api/admin/workers", (ClaimsPrincipal user, [Microsoft.AspNetCore.Mvc.FromServices] Aegis.Studio.Web.Workers.WorkerDirectory workers) =>
{
    if (!user.IsInRole("Administrator")) return Results.Forbid();
    return Results.Ok(workers.GetRoleMemberships(includeInactive: true));
}).RequireAuthorization();
app.MapPut("/api/admin/workers/{userName}/roles", (string userName, Aegis.Studio.Web.Workers.WorkerRolesRequest request, ClaimsPrincipal user, StudioEmployeeDirectoryStore employees, [Microsoft.AspNetCore.Mvc.FromServices] Aegis.Studio.Web.Workers.WorkerDirectory workers) =>
{
    if (!user.IsInRole("Administrator")) return Results.Forbid();
    var employee = employees.GetAll().FirstOrDefault(person => person.UserName.Equals(userName, StringComparison.OrdinalIgnoreCase));
    if (employee is null) return Results.NotFound(new { error = "Staff member was not found." });
    if (request.RoleCodes is null || request.RoleCodes.Count > 100 || request.RoleCodes.Any(string.IsNullOrWhiteSpace))
        return Results.BadRequest(new { error = "Choose valid Job Roles." });
    try
    {
        workers.SaveRoles(employee.UserName,employee.DisplayName,employee.EmailAddress,employee.IsActive && employee.IsAssignable,request.RoleCodes);
        return Results.Ok(workers.GetRoleMemberships(true).Where(person => person.UserName.Equals(employee.UserName,StringComparison.OrdinalIgnoreCase)));
    }
    catch (ArgumentException exception) { return Results.BadRequest(new { error = exception.Message }); }
}).RequireAuthorization();
app.MapPost("/api/admin/job-roles", (Aegis.Studio.Domain.Workers.JobRole request, ClaimsPrincipal user, [Microsoft.AspNetCore.Mvc.FromServices] Aegis.Studio.Web.Workers.WorkerDirectory workers) =>
{
    if (!user.IsInRole("Administrator")) return Results.Forbid();
    try { workers.SaveJobRole(request); return Results.Ok(request); }
    catch (ArgumentException exception) { return Results.BadRequest(new { error = exception.Message }); }
}).RequireAuthorization();
app.MapPut("/api/admin/job-roles/{code}/active", (string code, bool active, ClaimsPrincipal user, [Microsoft.AspNetCore.Mvc.FromServices] Aegis.Studio.Web.Workers.WorkerDirectory workers) =>
{
    if (!user.IsInRole("Administrator")) return Results.Forbid();
    try { workers.SetJobRoleActive(code, active); return Results.Ok(); }
    catch (KeyNotFoundException exception) { return Results.NotFound(new { error = exception.Message }); }
}).RequireAuthorization();
app.MapFallbackToFile("index.html").RequireAuthorization();
app.Run();
