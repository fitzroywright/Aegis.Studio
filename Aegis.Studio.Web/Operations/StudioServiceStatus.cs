using Aegis.Studio.Web.Persistence;
using Common.Storage;
using Npgsql;
namespace Aegis.Studio.Web.Operations;
public static class StudioServiceStatus
{
    public static void MapStudioServiceStatus(this WebApplication app)
    {
        PublicSiteSyncStatus.EnsureSchema(app.Services.GetRequiredService<StudioDatabase>());
        app.MapGet("/api/studio/about", (StudioDatabase db, IConfiguration configuration, IWebHostEnvironment environment) =>
        {
            var deployment = StudioDeploymentInfo.Read(configuration, environment.ContentRootPath);
            return Results.Ok(new {
                deployedVersion = deployment.Version,
                deployment.BuiltAtUtc,
                deployment.DeployedAtUtc,
                environment = environment.EnvironmentName,
                isDemo = environment.IsEnvironment("Demo"),
                publicSiteConfigured = PublicSiteSyncStatus.Source(configuration) is not null,
                lastSuccessfulPublicSiteSyncAtUtc = PublicSiteSyncStatus.LastSuccess(db, configuration)
            });
        }).RequireAuthorization();
        app.MapGet("/api/admin/studio-status",async(StudioDatabase db,IFileStorage storage,IConfiguration configuration,CancellationToken token)=>
        {
            object storageStatus;
            try{var health=await storage.CheckHealthAsync(token).WaitAsync(TimeSpan.FromSeconds(10),token);storageStatus=new{health.Available,health.Writable,health.Provider};}
            catch(Exception error) when(error is not OperationCanceledException || !token.IsCancellationRequested){storageStatus=new{available=false,writable=false,provider="Unavailable"};}
            var publicSite = new
            {
                originConfigured = PublicSiteSyncStatus.Source(configuration) is not null,
                pollingEnabled = configuration.GetValue<bool>("PublicSite:PollingEnabled"),
                galleryPushEnabled = configuration.GetValue<bool>("PublicSite:GalleryPushEnabled"),
                bookingCatalogPublishingEnabled = configuration.GetValue<bool>("PublicSite:BookingCatalogPublishingEnabled"),
                selectionPollingEnabled = configuration.GetValue<bool>("PublicSite:SelectionPollingEnabled"),
                quotationExchangeEnabled = configuration.GetValue<bool>("PublicSite:QuotationExchangeEnabled"),
                finalDeliveryExchangeEnabled = configuration.GetValue<bool>("PublicSite:FinalDeliveryExchangeEnabled"),
                sandboxCheckoutExchangeEnabled = configuration.GetValue<bool>("PublicSite:SandboxCheckoutExchangeEnabled"),
                sandboxCommerceExchangeEnabled = configuration.GetValue<bool>("PublicSite:SandboxCommerceExchangeEnabled"),
                lastSuccessfulExchangesAtUtc = PublicSiteSyncStatus.SuccessfulExchanges(db, configuration)
            };
            using var c=db.OpenConnection();using var cmd=new NpgsqlCommand("""
                select (select count(*) from studio_media_derivatives where status in ('Pending','Processing')),
                  (select count(*) from studio_media_derivatives where status='Failed'),
                  (select count(*) from studio_media_derivatives where status='Unsupported'),
                  (select count(*) from studio_outbound_email where status='Pending'),
                  (select count(*) from studio_notifications where status='Failed')
                """,c);using var r=await cmd.ExecuteReaderAsync(token);await r.ReadAsync(token);
            return Results.Ok(new{database="Available",storage=storageStatus,
                publicSite,
                previews=new{queued=r.GetInt64(0),failed=r.GetInt64(1),unsupported=r.GetInt64(2)},
                messaging=new{queuedEmails=r.GetInt64(3),failedNotifications=r.GetInt64(4)},
                galleryConfigured=!string.IsNullOrWhiteSpace(configuration["ClientGallery:Provider"]),
                diagnostics="Common.Diagnostics",checkedAtUtc=DateTimeOffset.UtcNow});
        }).RequireAuthorization(new Microsoft.AspNetCore.Authorization.AuthorizeAttribute{Roles="Administrator"});
    }
}

