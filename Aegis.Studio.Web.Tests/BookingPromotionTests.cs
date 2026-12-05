using System.Net;
using System.Net.Http.Json;
using System.Security.Claims;
using System.Text.Json;
using Aegis.Studio.Web.Bookings;
using Aegis.Studio.Web.Operations;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using SkiaSharp;
using Xunit;

namespace Aegis.Studio.Web.Tests;

public sealed class BookingPromotionTests
{
    private static PublicBookingSessionType Session(string id, BookingPromotion? promotion = null) =>
        new(id, id, "Portrait session", 60, 10, 15, 12500, 2500, "JMD", ["BK"],
            new Dictionary<string,int>(), true, true, Promotion: promotion);

    [Fact]
    public void HomepageBannerRequiresAnImageAndHeadlineAndIsOptIn()
    {
        var image = new BookingPromotionAsset(Guid.NewGuid(), Guid.NewGuid(), "A portrait");
        var banner = new BookingPromotion(Headline: "Family portraits", Image: image, HomepageBanner: true);
        banner.Validate(12500, 2500);
        Assert.Throws<ArgumentException>(() => (banner with { Image = null }).Validate(12500, 2500));
        Assert.Throws<ArgumentException>(() => (banner with { Headline = " " }).Validate(12500, 2500));

        var options = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        Assert.True(JsonSerializer.SerializeToElement(banner, options).GetProperty("homepageBanner").GetBoolean());
        Assert.False(JsonSerializer.SerializeToElement(banner with { HomepageBanner = false }, options)
            .TryGetProperty("homepageBanner", out _));
        Assert.False(JsonSerializer.Deserialize<BookingPromotion>("{}", options)!.HomepageBanner);
    }

    [Fact]
    public void OnlySupportedStillImagesAreOptimizedAndThumbnailed()
    {
        foreach (var (type,format) in new[]
        {
            ("image/jpeg",SKEncodedImageFormat.Jpeg),
            ("image/png",SKEncodedImageFormat.Png),
            ("image/webp",SKEncodedImageFormat.Webp)
        })
        {
            byte[] input = Photo(format);
            var optimized = BookingPromotionMedia.Prepare(type, input);
            Assert.Equal("image/webp", optimized.ContentType);
            using var full = SKBitmap.Decode(optimized.Bytes);
            using var thumbnail = SKBitmap.Decode(optimized.Thumbnail!);
            Assert.Equal(1600,full.Width);
            Assert.Equal(400,thumbnail.Width);
            Assert.Throws<ArgumentException>(() => BookingPromotionMedia.Prepare("audio/mpeg", input));
            Assert.Throws<ArgumentException>(() => BookingPromotionMedia.Prepare(type, [1, 2, 3]));
        }
        Assert.Throws<ArgumentException>(() => BookingPromotionMedia.Prepare("image/jpeg", Photo()));
        Assert.Throws<ArgumentException>(() => BookingPromotionMedia.Prepare("image/svg+xml", "<svg/>"u8.ToArray()));
    }

    [Fact]
    public void OptimizationPreservesTransparentImagePixels()
    {
        using var input = new SKBitmap(16,16);
        input.Erase(SKColors.Transparent);
        input.SetPixel(8,8,SKColors.Magenta);
        using var png = input.Encode(SKEncodedImageFormat.Png,100);
        var optimized = BookingPromotionMedia.Prepare("image/png",png.ToArray());
        using var image = SKBitmap.Decode(optimized.Bytes);
        Assert.Equal(0,image.GetPixel(0,0).Alpha);
        Assert.Equal(255,image.GetPixel(8,8).Alpha);
    }

    [Fact]
    public void AudioMustContainWholeFramesMatchingItsMimeType()
    {
        byte[] frame = new byte[417];
        new byte[] {0xff, 0xfb, 0x90, 0x64}.CopyTo(frame, 0);
        byte[] mp3 = [..frame,..frame];
        byte[] aacFrame = [0xff,0xf1,0x50,0x80,0x01,0x3f,0xfc,0,0];
        byte[] aac = [..aacFrame,..aacFrame];
        Assert.Equal(mp3, BookingPromotionMedia.Prepare("audio/mpeg", mp3).Bytes);
        Assert.Equal(aac, BookingPromotionMedia.Prepare("audio/aac", aac).Bytes);
        Assert.Throws<ArgumentException>(() => BookingPromotionMedia.Prepare("audio/mpeg", aac));
        Assert.Throws<ArgumentException>(() => BookingPromotionMedia.Prepare("audio/aac", aac[..^1]));
        Assert.Throws<ArgumentException>(() => BookingPromotionMedia.Prepare("audio/mpeg", frame));
    }

    [StudioPostgresFact]
    public async Task DraftsAreRevisionCheckedAndMediaPublicationCanRetryWithoutDanglingReferences()
    {
        using var context = new IntegratedWorkflowTests.WorkflowContext();
        var store = new StudioPublicBookingCatalogStore(context.Database);
        store.EnsureSchema();
        var original = store.Save([Session("portrait"), Session("legacy")]);
        Assert.All(store.Get().SessionTypes, x => Assert.Null(x.Promotion));
        var draft = store.StageMedia("portrait", null, BookingPromotionMedia.Prepare("image/png", Photo()));
        Assert.Throws<ArgumentException>(() => store.Save([Session("portrait", new(Image: draft))], original.Revision));
        draft = draft with { AltText = "A family portrait" };
        Assert.Throws<ArgumentException>(() => store.Save([Session("legacy", new(Image: draft))], original.Revision));
        Assert.Throws<ArgumentException>(() => store.Save([Session("portrait", new(PriceMinor: 2499))], original.Revision));
        Assert.Throws<ArgumentException>(() => store.Save([Session("portrait", new(PriceMinor: 12500))], original.Revision));
        var first = new BookingPromotion(Headline: "Family offer", Image: draft, PriceMinor: 8000, Featured: true,
            Inclusions: ["Two prints"], EndsAt: DateTimeOffset.UtcNow.AddDays(2), DisplayOrder: 3);
        var saved = store.Save([Session("portrait", first), Session("legacy")], original.Revision);
        Assert.Throws<InvalidOperationException>(() => store.Save(original.SessionTypes, original.Revision));
        Assert.Equal("Family offer", store.Get().SessionTypes.Single(x => x.Id == "portrait").Promotion!.Headline);

        var replacement = store.StageMedia("portrait", draft.Id, BookingPromotionMedia.Prepare("image/png", Photo())) with { AltText = "Another portrait" };
        Assert.Equal(draft.Id, replacement.Id);
        Assert.NotEqual(draft.Version, replacement.Version);
        Assert.NotNull(store.GetMedia("portrait", draft.Id, draft.Version));
        var updated = store.Save([Session("portrait", first with { Image = replacement, Headline = "Updated offer" }), Session("legacy")], saved.Revision);

        var transport = new TestPublisher();
        using var site = new PublicBookingSiteClient(new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string,string?>
        {
            ["PublicSite:BaseUrl"]="https://site.example.test/",
            ["PublicSite:IntegrationToken"]=new string('s',40)
        }).Build(), transport);
        await Assert.ThrowsAsync<HttpRequestException>(() =>
            StudioPublicBookingCatalogPublisher.PublishCatalog(site, store, store.Get(true), default));
        Assert.Single(transport.Paths);
        Assert.Contains(replacement.Version.ToString(),transport.Paths.Single());
        Assert.EndsWith("/main",transport.Paths.Single());
        store.RecordCatalogSynchronization(updated.Revision,"https://site.example.test",false);
        Assert.Equal("Retrying",JsonSerializer.SerializeToElement(store.GetCatalogSynchronization("https://site.example.test",true)).GetProperty("status").GetString());

        var result = await StudioPublicBookingCatalogPublisher.PublishCatalog(site, store, store.Get(true), default);
        Assert.Equal(17,result.GetProperty("revision").GetInt32());
        Assert.EndsWith("/thumbnail",transport.Paths[2]);
        Assert.EndsWith("/catalog",transport.Paths[3]);
        Assert.Contains("Updated offer",transport.Catalog!);
        Assert.DoesNotContain(draft.Version.ToString(),transport.Catalog!);
        store.RecordCatalogSynchronization(updated.Revision,"https://site.example.test",true);
        Assert.Equal("Synchronized",JsonSerializer.SerializeToElement(store.GetCatalogSynchronization("https://site.example.test",true)).GetProperty("status").GetString());
        Assert.Equal("Pending",JsonSerializer.SerializeToElement(store.GetCatalogSynchronization("https://new.example.test",true)).GetProperty("status").GetString());

        store.SetPublication("portrait",new(false, updated.Revision));
        Assert.DoesNotContain(store.Get(true).SessionTypes, x => x.Id == "portrait");
        await StudioPublicBookingCatalogPublisher.PublishCatalog(site, store, store.Get(true), default);
        Assert.DoesNotContain("Updated offer",transport.Catalog!);
        Assert.Contains("legacy",transport.Catalog!);
    }

    [StudioPostgresFact]
    public async Task OnlyAdministratorsCanStageOrPreviewPromotionMedia()
    {
        using var context = new IntegratedWorkflowTests.WorkflowContext();
        var store = new StudioPublicBookingCatalogStore(context.Database);
        store.EnsureSchema();
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Configuration["BookingPromotions:MaxImageBytes"] = "400000";
        builder.Services.AddSingleton(store);
        builder.Services.AddSingleton(context.Database);
        builder.Services.AddAuthentication(CookieAuthenticationDefaults.AuthenticationScheme).AddCookie(options =>
        {
            options.Events.OnRedirectToLogin = ctx => { ctx.Response.StatusCode = 401; return Task.CompletedTask; };
            options.Events.OnRedirectToAccessDenied = ctx => { ctx.Response.StatusCode = 403; return Task.CompletedTask; };
        });
        builder.Services.AddAuthorization();
        await using var app = builder.Build();
        app.UseAuthentication();
        app.Use(async (http,next) =>
        {
            if (http.Request.Headers["X-Test-Role"].ToString() is {Length: > 0} role)
                http.User = new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.Role,role)],"test"));
            await next();
        });
        app.UseAuthorization();
        app.MapStudioPublicBookingCatalog();
        await app.StartAsync();
        using var http = new HttpClient(new HttpClientHandler {AllowAutoRedirect=false}) {BaseAddress=new Uri(app.Urls.Single())};
        const string path = "/api/admin/public-booking/session-types/portrait/promotion-media";
        byte[] image = Photo();
        Task<HttpResponseMessage> Stage(byte[] bytes, string type = "image/png")
        {
            var body = new ByteArrayContent(bytes);
            body.Headers.ContentType = new(type);
            return http.PostAsync(path,body);
        }
        using var script = await http.GetAsync("/booking-session-card.js");
        Assert.Equal(HttpStatusCode.OK,script.StatusCode);
        Assert.Contains("StudioBookingSessionCard",await script.Content.ReadAsStringAsync());
        using var unauthenticated = await Stage(image);
        Assert.Equal(HttpStatusCode.Unauthorized, unauthenticated.StatusCode);
        http.DefaultRequestHeaders.Add("X-Test-Role","Staff");
        using var staff = await Stage(image);
        Assert.Equal(HttpStatusCode.Forbidden, staff.StatusCode);
        http.DefaultRequestHeaders.Remove("X-Test-Role");
        http.DefaultRequestHeaders.Add("X-Test-Role","Administrator");
        using var overLimit = await Stage(new byte[400001]);
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge,overLimit.StatusCode);
        using var mismatch = await Stage(image, "image/jpeg");
        Assert.Equal(HttpStatusCode.BadRequest,mismatch.StatusCode);
        using var staged = await Stage(image);
        Assert.Equal(HttpStatusCode.OK, staged.StatusCode);
        var asset = (await staged.Content.ReadFromJsonAsync<BookingPromotionAsset>())!;
        var url = $"{path}/{asset.Id:D}/{asset.Version:D}?thumbnail=true";
        using var preview = await http.GetAsync(url);
        Assert.Equal(HttpStatusCode.OK,preview.StatusCode);
        Assert.Equal("image/webp",preview.Content.Headers.ContentType?.MediaType);
        Assert.True(preview.Headers.CacheControl?.NoStore);
        http.DefaultRequestHeaders.Remove("X-Test-Role");
        using var unauthorizedPreview = await http.GetAsync(url);
        Assert.Equal(HttpStatusCode.Unauthorized,unauthorizedPreview.StatusCode);
    }

    [StudioPostgresFact]
    public void DemoUsesTheBookingCatalogAndLocalIllustrations()
    {
        using var context = new IntegratedWorkflowTests.WorkflowContext();
        DemoBookingCatalog.Seed(context.Database);
        var store = new StudioPublicBookingCatalogStore(context.Database);
        var rows = store.Get(true).SessionTypes;
        Assert.Equal(5, rows.Count(x => x.Promotion is not null));
        var wedding = rows.Single(x => x.Promotion?.Headline == "Wedding Photography");
        var sample = Assert.Single(wedding.Promotion!.Samples!);
        Assert.NotNull(store.GetMedia(wedding.Id,sample.Id,sample.Version)?.Thumbnail);
    }

    private static byte[] Photo(SKEncodedImageFormat format = SKEncodedImageFormat.Png)
    {
        using var image = new SKBitmap(1700,600);
        image.Erase(SKColors.Sienna);
        using var encoded = image.Encode(format,85);
        return encoded.ToArray();
    }

    private sealed class TestPublisher : HttpMessageHandler
    {
        internal List<string> Paths { get; } = [];
        internal string? Catalog { get; private set; }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            string path = request.RequestUri!.AbsolutePath;
            Paths.Add(path);
            if (Paths.Count == 1) return new(HttpStatusCode.ServiceUnavailable);
            if (path.EndsWith("/catalog",StringComparison.Ordinal))
            {
                Catalog = await request.Content!.ReadAsStringAsync(ct);
                return new(HttpStatusCode.OK) { Content = JsonContent.Create(new { revision = 17 }) };
            }
            return new(HttpStatusCode.NoContent);
        }
    }
}
