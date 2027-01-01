using System.Net;
using System.Net.Http.Json;
using System.Security.Claims;
using Aegis.Studio.Web.Authentication;
using Aegis.Studio.Web.Operations;
using Common.Security.Abstractions;
using Common.Security.Hosting;
using Common.Security.Models;
using Common.Security.Services;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Npgsql;
using Xunit;
using Fixture = Aegis.Studio.Web.Tests.DemoStaffAuthenticationTests.Fixture;

namespace Aegis.Studio.Web.Tests;

public sealed class LinkedDirectoryTests
{
    private const string Domain = "bf00d3a5-cee8-4231-bd33-dd6ef4fb6ea4";
    private static readonly ExternalIdentityKey Employee = new("active-directory", Domain, Guid.NewGuid().ToString("D"));
    private static VerifiedIdentity Proof(ExternalIdentityKey key, string? adminDomain = null) =>
        new(key, AuthenticationProviderKind.ActiveDirectory, "renamed.login", "AD Name", DateTimeOffset.UtcNow,
            "ldaps-password", groups: ["Domain Admins", "ad-domain-admins:" + Domain],
            claims: adminDomain is null ? null : new Dictionary<string,string> { ["ad.domain-admin"] = adminDomain });

    private sealed class DirectoryStub : IAuthenticator
    {
        internal int Calls;
        public AuthenticationResult Authenticate(string loginName, string password)
        {
            Calls++;
            return loginName switch
            {
                "unavailable" => throw new TimeoutException(password),
                "disabled" => AuthenticationResult.Failed(AuthenticationFailure.Disabled),
                "unlinked" => AuthenticationResult.Succeeded(Proof(new("active-directory", Domain, Guid.NewGuid().ToString()))),
                "approved" when password == "directory test phrase" => AuthenticationResult.Succeeded(Proof(Employee)),
                _ => AuthenticationResult.Failed()
            };
        }
    }

    [StudioPostgresFact]
    public async Task ExplicitProvidersStayIndependentAndOnlyPrelinkedStaffWithRolesCanSignIn()
    {
        await using var f = await Fixture.Create();
        const string localPassword = "isolated local admin fixture";
        var local = f.Accounts.Create(new("local-id", "emergency", "Emergency", AuthenticationProviderKind.LocalDatabase,
            AccountPopulation.Staff, SecurityAccountStatus.Active), "fixture", localPassword);
        f.Roles.EnsureAdministrator(local.LoginName);
        var staff = f.Accounts.Create(new("staff-id", "historic.login", "Existing", AuthenticationProviderKind.ActiveDirectory,
            AccountPopulation.Staff, SecurityAccountStatus.Active, Employee), "fixture");
        var front = f.Roles.GetRoles().Single(r => r.Name == StudioRoleNames.FrontDesk);
        var stub = new DirectoryStub();
        var builder = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = "Production" });
        builder.Configuration.AddInMemoryCollection(new Dictionary<string,string?>
        {
            ["Authentication:Provider"] = "LocalDatabase",
            ["Authentication:LinkedDirectory"] = "true",
            ["AuthenticationPlugin:Enabled"] = "true",
            ["AuthenticationPlugin:Settings:RequireExplicitUpn"] = "true"
        });
        builder.Services.AddSingleton<IAuthenticator>(stub);
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Services.AddSingleton(f.Database);
        builder.Services.AddSingleton<Aegis.Studio.Web.Profiles.UserProfileStore>();
        builder.Services.AddSingleton<ILocalCredentialStore>(f.Accounts);
        builder.Services.AddSingleton<IAccountStore>(f.Accounts);
        builder.Services.AddSingleton(new AccountProvisioningService(f.Accounts));
        builder.Services.AddRateLimiter(options => options.AddPolicy(AccountSecurityHosting.LoginRateLimit,
            _ => System.Threading.RateLimiting.RateLimitPartition.GetNoLimiter("fixture")));
        builder.Services.AddAuthentication(CookieAuthenticationDefaults.AuthenticationScheme).AddCookie(options =>
        {
            options.Events.OnValidatePrincipal = StudioSignIn.ValidateCookieAsync;
            options.Events.OnRedirectToLogin = context => { context.Response.StatusCode = 401; return Task.CompletedTask; };
        });
        builder.Services.AddAuthorization(options => options.FallbackPolicy = new AuthorizationPolicyBuilder().RequireAuthenticatedUser().Build());
        await using var app = builder.Build();
        app.UseAuthentication();
        app.UseRateLimiter();
        app.Use(StudioPreviewAccess.GuardAsync);
        app.UseAuthorization();
        app.MapStudioAuthentication();
        app.MapGet("/api/protected", () => Results.Ok()).RequireAuthorization(policy => policy.RequireRole(StudioRoleNames.Administrator));
        await app.StartAsync();
        try
        {
            var jar = new CookieContainer();
            var address = new Uri(app.Urls.Single());
            using var client = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, CookieContainer = jar }) { BaseAddress = address };
            async Task<HttpStatusCode> SignIn(string name, string password, string? method = "ActiveDirectory")
            {
                using var reply = await client.PostAsJsonAsync("/api/auth/login", new LoginRequest(name, password, method));
                string body = await reply.Content.ReadAsStringAsync();
                Assert.DoesNotContain(password, body);
                if (reply.IsSuccessStatusCode && name == "approved") Assert.Contains("historic.login", body);
                return reply.StatusCode;
            }
            Assert.Equal(HttpStatusCode.Unauthorized, await SignIn("disabled", "directory test phrase"));
            Assert.Equal(HttpStatusCode.Unauthorized, await SignIn("approved", "incorrect"));
            Assert.Equal(HttpStatusCode.Forbidden, await SignIn("unlinked", "directory test phrase"));
            Assert.Equal(HttpStatusCode.Forbidden, await SignIn("approved", "directory test phrase"));
            Assert.Equal(HttpStatusCode.BadRequest, await SignIn("approved", "directory test phrase", "Mock"));
            Assert.Empty(jar.GetCookies(address));
            Assert.Equal(2, f.Accounts.List().Count);
            f.Roles.SaveMember(front.Id, new(staff.LoginName, staff.DisplayName));
            Assert.Equal(HttpStatusCode.OK, await SignIn("approved", "directory test phrase"));
            Assert.NotEqual(HttpStatusCode.OK, (await client.GetAsync("/api/protected")).StatusCode);
            f.Accounts.SetStatus(staff.Id, SecurityAccountStatus.Disabled, "fixture");
            Assert.Equal(HttpStatusCode.Forbidden, await SignIn("approved", "directory test phrase"));
            Assert.Equal(HttpStatusCode.Unauthorized, await SignIn("unavailable", "sensitive-outage-marker"));
            int attempts = stub.Calls;
            Assert.Equal(HttpStatusCode.OK, await SignIn("emergency", localPassword, null));
            Assert.Equal(attempts, stub.Calls);
            Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/api/protected")).StatusCode);
            Assert.DoesNotContain(localPassword, new LoginRequest("emergency", localPassword).ToString());
        }
        finally { await app.StopAsync(); }
    }

    [StudioPostgresFact]
    public async Task AdminRequiresProtectedRoleOrVerifiedSameDomainMembership()
    {
        await using var f = await Fixture.Create();
        using var services = f.Services();
        var account = f.Accounts.Create(new("owner-id","existing.login","Existing Name",AuthenticationProviderKind.ActiveDirectory,
            AccountPopulation.Staff,SecurityAccountStatus.Active,Employee),"fixture");
        var roleId = Guid.Parse("c5418c77-3c47-4fae-9615-707aa323fbf8");
        using var db = f.Database.OpenConnection();
        using var cmd = new NpgsqlCommand("""
            insert into studio_global_operational_roles(id,name,created_at_utc,updated_at_utc)
            values ($1,'Studio Admin',now(),now());
            """, db);
        cmd.Parameters.AddWithValue(roleId);
        cmd.ExecuteNonQuery();
        cmd.CommandText = "insert into studio_global_operational_role_permissions(role_id,permission_key) values ($1,'*')";
        cmd.ExecuteNonQuery();
        f.Roles.SaveGroupMapping("ad-domain-admins:" + Domain, roleId);
        Task<ClaimsPrincipal?> Login(string? admin = null) =>
            StudioSignIn.CreatePrincipalAsync(Proof(Employee,admin),services,default,linkedDirectory:true);
        Assert.Null(await Login());
        Assert.Null(await Login("different-domain"));
        var principal = await Login(Domain);
        Assert.True(principal!.IsInRole(StudioRoleNames.Administrator));
        Assert.True(principal.IsInRole(StudioRoleNames.StudioAdmin));
        Assert.Equal(account.Id, principal.FindFirstValue(AccountSecurityHosting.AccountIdClaim));
        Assert.Null(await Login());
        f.Roles.SaveMember(roleId, new(account.LoginName,account.DisplayName));
        Assert.True((await Login())!.IsInRole(StudioRoleNames.Administrator));
        f.Accounts.Unlink(account.Id,Employee,"fixture");
        Assert.Null(await Login(Domain));
        Assert.Single(f.Accounts.List());
    }
}
