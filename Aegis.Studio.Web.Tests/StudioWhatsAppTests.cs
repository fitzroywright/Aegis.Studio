using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Security.Claims;
using Aegis.Studio.Web.Crm;
using Aegis.Studio.Web.Email;
using Aegis.Studio.Web.Messaging;
using Aegis.Studio.Web.Messaging.WhatsApp;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Storage;
using Aegis.Studio.Web.Workflow;
using Common.Messaging;
using Common.Secrets;
using Common.Storage;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;
using Xunit;
using CrmFixture = Aegis.Studio.Web.Tests.CrmTests.Fixture;

namespace Aegis.Studio.Web.Tests;

[Collection("Studio email database")]
public sealed class StudioWhatsAppTests
{
    private const string Verify = "fixture-verification";
    private const string AppSecret = "fixture-only-secret";
    private const string Recipient = "+18765550101";
    private const string Unknown = "+18765550102";
    private static readonly StudioWhatsAppOptions Options = new()
    {
        PhoneNumberId = "100", MessagingAccountId = "200", AllowedParticipants = [Recipient, Unknown],
        Templates = [new("hello_world", "en_US")]
    };

    private static readonly StudioWhatsAppOptions Second = new()
    {
        PhoneNumberId = "101", MessagingAccountId = "201", AllowedParticipants = [Recipient],
        AccessTokenSecretName = "messaging/whatsapp/second-access-token", DisplayName = "Second line", DefaultWorkspace = "Corporate"
    };
    private static readonly StudioWhatsAppSettings Settings = new([Options]);

    [Theory]
    [InlineData("876-555-0101", Recipient)]
    [InlineData("0018765550101", Recipient)]
    [InlineData("+1 (876) 555-0101", Recipient)]
    [InlineData("+1 876 555 0101 x200", null)]
    [InlineData("123+456789", null)]
    public void NormalizesRecipient(string input, string? expected) =>
        Assert.Equal(expected, StudioWhatsAppOptions.Normalize(input));

    [Fact]
    public void ConfiguredSenderWorksWithoutAnAccountMode()
    {
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Messaging:WhatsApp:Enabled"] = "true",
            ["Messaging:WhatsApp:PhoneNumberId"] = "100",
            ["Messaging:WhatsApp:MessagingAccountId"] = "200"
        }).Build();
        var unrestricted = Assert.Single(StudioWhatsAppSettings.Load(configuration).Senders);
        Assert.True(unrestricted.Allows(Recipient));
        Assert.Equal("Meta:200:100", unrestricted.Scope);

        configuration["Messaging:WhatsApp:AllowedParticipants:0"] = Recipient;
        var restricted = Assert.Single(StudioWhatsAppSettings.Load(configuration).Senders);
        Assert.True(restricted.Allows(Recipient));
        Assert.False(restricted.Allows(Unknown));
        Assert.Equal(unrestricted.Scope, restricted.Scope);
    }

    [Fact]
    public void SenderConfigurationOrdersTheDefaultAndPreservesLegacyRestrictions()
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Messaging:WhatsApp:Enabled"] = "true",
            ["Messaging:WhatsApp:PhoneNumberId"] = Options.PhoneNumberId,
            ["Messaging:WhatsApp:MessagingAccountId"] = Options.MessagingAccountId,
            ["Messaging:WhatsApp:TestParticipants:0"] = Recipient
        }).Build();

        Assert.False(Assert.Single(StudioWhatsAppSettings.Load(config).Senders).Allows(Unknown));
        config["Messaging:WhatsApp:Senders:0:PhoneNumberId"] = Options.PhoneNumberId;
        config["Messaging:WhatsApp:Senders:0:MessagingAccountId"] = Options.MessagingAccountId;
        config["Messaging:WhatsApp:Senders:1:PhoneNumberId"] = Second.PhoneNumberId;
        config["Messaging:WhatsApp:Senders:1:MessagingAccountId"] = Second.MessagingAccountId;
        config["Messaging:WhatsApp:Senders:1:AllowedParticipants:0"] = Unknown;
        config["Messaging:WhatsApp:Senders:1:AccessTokenSecretName"] = Second.AccessTokenSecretName;
        config["Messaging:WhatsApp:DefaultPhoneNumberId"] = Second.PhoneNumberId;

        var settings = StudioWhatsAppSettings.Load(config);
        Assert.Equal(new[] { Second.Scope, Options.Scope }, settings.Scopes);
        Assert.Equal(Second.AccessTokenSecretName, settings.Senders[0].AccessTokenSecretName);
        Assert.False(settings.Senders[0].Allows(Recipient));
        Assert.False(settings.Senders[1].Allows(Unknown));

        config["Messaging:WhatsApp:DefaultPhoneNumberId"] = "999";
        Assert.Throws<InvalidOperationException>(() => StudioWhatsAppSettings.Load(config));
        config["Messaging:WhatsApp:DefaultPhoneNumberId"] = Options.PhoneNumberId;
        config["Messaging:WhatsApp:Senders:1:PhoneNumberId"] = Options.PhoneNumberId;
        Assert.Throws<InvalidOperationException>(() => StudioWhatsAppSettings.Load(config));
        config["Messaging:WhatsApp:Mode"] = "Disabled";
        Assert.False(StudioWhatsAppSettings.Load(config).Enabled);
    }

    [Fact]
    public void SignatureUsesExactBytesAndExpectedAccount()
    {
        byte[] raw = Encoding.UTF8.GetBytes(Envelope("100", "200", Inbound("wamid.valid", Recipient, "Hello")));
        Assert.True(StudioWhatsAppWebhook.SignatureMatches(AppSecret, raw, Signature(raw)));
        Assert.False(StudioWhatsAppWebhook.SignatureMatches(AppSecret, [.. raw, 32], Signature(raw)));
        Assert.False(StudioWhatsAppWebhook.SignatureMatches(AppSecret, raw, "sha256=invalid"));
        using var doc = JsonDocument.Parse(Envelope("999", "200", Inbound("wamid.wrong", Recipient, "Ignore")));
        Assert.Null(StudioWhatsAppWebhook.Parse(doc.RootElement, Settings));
        using var denied = JsonDocument.Parse(Envelope("100", "200", Inbound("wamid.stranger", "+18765550103", "Ignore")));
        Assert.Empty(StudioWhatsAppWebhook.Parse(denied.RootElement, Settings)!);
    }

    [Fact]
    public void WebhookAcceptsMultipleNumbersInOneMessagingAccountEntry()
    {
        var second = Second with { MessagingAccountId = Options.MessagingAccountId };
        var settings = new StudioWhatsAppSettings([Options, second]);
        using var json = JsonDocument.Parse(JsonSerializer.Serialize(new
        {
            @object = "whatsapp_business_account",
            entry = new[] { new
            {
                id = Options.MessagingAccountId,
                changes = new[]
                {
                    Change(Options.PhoneNumberId, Inbound("wamid.first", Recipient, "First")),
                    Change(second.PhoneNumberId, Inbound("wamid.second", Recipient, "Second")),
                    Change("999", Inbound("wamid.other", Recipient, "Ignored"))
                }
            } }
        }));
        Assert.Equal(new[] { Options.Scope, second.Scope },
            StudioWhatsAppWebhook.Parse(json.RootElement, settings)!.Select(item => item.Scope));
    }

    [StudioPostgresFact]
    public async Task WebhookPersistsBeforeAcknowledgeAndRestartsIntoUnifiedInbox()
    {
        await using var f = await Fixture.Create();
        var (db, conversations, inbound) = (f.Database, f.Conversations, f.Inbound);
        var crm = new CrmStore(db, f.Administrator);
        Guid existing = crm.Save(null, new("Existing client", Phone: "876 555 0101"));
        Guid manual = crm.Save(null, new("Different client", Phone: "+18765550109"));

        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Services.AddSingleton(Settings);
        builder.Services.AddSingleton<ISecretProvider>(new TestSecrets());
        builder.Services.AddSingleton(inbound);
        builder.Services.AddAuthentication(CookieAuthenticationDefaults.AuthenticationScheme).AddCookie(o =>
            o.Events.OnRedirectToLogin = context => { context.Response.StatusCode = 401; return Task.CompletedTask; });
        builder.Services.AddAuthorization(o => o.FallbackPolicy = new AuthorizationPolicyBuilder().RequireAuthenticatedUser().Build());
        await using var app = builder.Build();
        app.UseAuthentication();
        app.UseAuthorization();
        StudioWhatsAppWebhook.Map(app);
        app.MapGet("/api/protected", () => Results.Ok());
        await app.StartAsync();
        using var client = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false }) { BaseAddress = new Uri(app.Urls.Single()) };
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/protected")).StatusCode);
        Assert.Equal("987654-test", await client.GetStringAsync($"/api/webhooks/whatsapp?hub.mode=subscribe&hub.challenge=987654-test&hub.verify_token={Verify}"));
        Assert.Equal(HttpStatusCode.Forbidden, (await client.GetAsync("/api/webhooks/whatsapp?hub.mode=subscribe&hub.challenge=987654&hub.verify_token=wrong")).StatusCode);

        string payload = Envelope("100", "200", Inbound("wamid.known", Recipient, "Can we book on Friday?"), Inbound("wamid.unknown", Unknown, "Hi"));
        Assert.Equal(HttpStatusCode.Forbidden, await Post(client, payload, valid: false));
        Assert.Equal(0L, f.Count("studio_whatsapp_events"));
        Assert.Equal(HttpStatusCode.OK, await Post(client, payload));
        Assert.Equal(HttpStatusCode.OK, await Post(client, payload));
        Assert.Equal(2L, f.Count("studio_whatsapp_events"));
        Assert.Equal(0L, f.Count("studio_messages"));
        await app.StopAsync();

        f.SimulateLegacyWebhookNamespace();
        StudioUnifiedMessaging.EnsureSchema(db);
        var restarted = new StudioWhatsAppInbound(db, Settings, conversations, f.Images);
        Assert.True(await restarted.ProcessNextAsync(default));
        Assert.True(await restarted.ProcessNextAsync(default));
        Assert.False(await restarted.ProcessNextAsync(default));
        var inbox = new StudioUnifiedInbox(db, new(db), new(db));
        var page = inbox.Get(f.Administrator, 0, 10, null, null, mailbox: "unassigned", channel: "WhatsApp");
        Assert.Equal(2, page.Total);
        Assert.Empty(inbox.Get(f.Administrator, 0, 10, null, null, mailbox: "workspace", channel: "WhatsApp").Items);
        Assert.Empty(inbox.Get(f.Administrator, 0, 10, null, null, mailbox: "mine", channel: "WhatsApp").Items);
        var received = Assert.Single(page.Items, row => row.Message.Body == "Can we book on Friday?");
        Assert.Equal(WorkflowRules.UnassignedWorkspaceId, received.Thread.ScopeId);
        Assert.True(received.IsUnread);
        Assert.Empty(inbox.Get(f.Other, 0, 10, null, null, channel: "WhatsApp").Items);
        Assert.Equal(existing, f.Associations.Get(received.Thread.Id, f.Administrator).ClientId);
        var unmatched = Assert.Single(page.Items, row => row.Message.Body == "Hi");
        Assert.Null(f.Associations.Get(unmatched.Thread.Id, f.Administrator).ClientId);
        f.Associations.SetClient(unmatched.Thread.Id, manual, f.Administrator);
        Assert.Equal(manual, f.Associations.Get(unmatched.Thread.Id, f.Administrator).ClientId);
        inbox.MarkIncomingDisplayed(received.Thread.Id, received.Message.Id, f.Administrator);
        Assert.False(Assert.Single(inbox.Get(f.Administrator, 0, 1, "Friday", null).Items).IsUnread);

        f.MoveEnquiryToBusinessWorkspace(received.Thread.Id);
        using var followUp = JsonDocument.Parse(Envelope("100", "200", Inbound("wamid.follow-up", Recipient, "Saturday?")));
        await restarted.EnqueueAsync(StudioWhatsAppWebhook.Parse(followUp.RootElement, Settings)!, default);
        Assert.True(await restarted.ProcessNextAsync(default));
        var routed = Assert.Single(inbox.Get(f.Administrator, 0, 10, "Saturday?", null, mailbox: "workspace", channel: "WhatsApp").Items);
        Assert.Equal(received.Thread.Id, routed.Thread.Id);
        Assert.Empty(inbox.Get(f.Administrator, 0, 10, "Saturday?", null, mailbox: "unassigned", channel: "WhatsApp").Items);
    }

    [StudioPostgresFact]
    public async Task ReplyUsesExistingOutboxIsIdempotentAndReconcilesOutOfOrderStatuses()
    {
        await using var f = await Fixture.Create();
        var (db, conversations, inbound) = (f.Database, f.Conversations, f.Inbound);
        using var json = JsonDocument.Parse(Envelope("100", "200", Inbound("wamid.one", Recipient, "Hello")));
        await inbound.EnqueueAsync(StudioWhatsAppWebhook.Parse(json.RootElement, Settings)!, default);
        Assert.True(await inbound.ProcessNextAsync(default));
        var conversation = Assert.Single(f.Studio.GetConversations(null));
        Guid key = Guid.NewGuid();
        var request = new AddMessageRequest("Friday works.", false, RequestId: key, ReplyToMessageId: conversation.Messages.Single().Id);
        Assert.IsType<Microsoft.AspNetCore.Http.HttpResults.ForbidHttpResult>(conversations.Queue(conversation, request, f.Other));
        Assert.Equal(200, ((IStatusCodeHttpResult)conversations.Queue(conversation, request, f.Administrator)).StatusCode);
        Assert.Equal(200, ((IStatusCodeHttpResult)conversations.Queue(conversation, request, f.Administrator)).StatusCode);
        var queued = Assert.Single(f.Outbox.GetPending());
        var lease = Guid.NewGuid();
        Assert.Equal(key, f.Outbox.ClaimNext(["WhatsApp"], lease)!.Id);
        var fake = new FakeMeta();
        var transport = new StudioWhatsAppChannel(Settings, conversations, db, fake, new TestSecrets());
        var send = new MessageRequest { Body = queued.Body, Metadata = JsonSerializer.Deserialize<Dictionary<string, string>>(queued.DeliveryMetadata) };
        await Assert.ThrowsAsync<WhatsAppDispatchException>(() =>
            transport.DispatchAsync(new("other", "Unapproved", Mobile: "+18765550103"), send, key, default));
        Assert.Equal(0, fake.Submissions);
        var result = await transport.DispatchAsync(new("fixture", "Fixture", Mobile: Recipient), send, key, default);
        Assert.Equal("wamid.reply", result.ProviderId);
        Assert.Equal(result, await transport.DispatchAsync(new("fixture", "Fixture", Mobile: Recipient), send, key, default));
        Assert.Equal(1, fake.Submissions);
        Assert.Contains("wamid.one", fake.Body);
        f.Outbox.MarkWhatsAppAccepted(key, lease, result.ProviderId);

        string timestamp = DateTimeOffset.UtcNow.ToUnixTimeSeconds().ToString(System.Globalization.CultureInfo.InvariantCulture);
        foreach (string state in new[] { "read", "delivered", "sent", "failed" })
        {
            await inbound.EnqueueAsync([new(Options.Scope, $"status:{state}", "status", Recipient, JsonSerializer.SerializeToElement(new
            {
                id = "wamid.reply", status = state, timestamp
            }))], default);
            Assert.True(await inbound.ProcessNextAsync(default));
        }
        Assert.Equal("Read", f.Outbox.GetDelivery(key)!.Status);
    }

    [StudioPostgresFact]
    public async Task MultipleNumbersKeepSeparateConversationsAndUseTheirOwnSenderForReplies()
    {
        var settings = new StudioWhatsAppSettings([Second, Options]);
        await using var f = await Fixture.Create(settings);
        var conversations = f.Conversations;
        Assert.Equal(new[] { "101", "100" }, conversations.ComposeOptions(f.Administrator).Select(sender => sender.PhoneNumberId));
        Assert.Throws<UnauthorizedAccessException>(() => conversations.ComposeOptions(f.Other));

        string payload = JsonSerializer.Serialize(new
        {
            @object = "whatsapp_business_account",
            entry = new[]
            {
                Entry("100", "200", Inbound("wamid.first-line", Recipient, "First line")),
                Entry("101", "201", Inbound("wamid.second-line", Recipient, "Second line"),
                    Inbound("wamid.restricted", Unknown, "Restricted")),
                Entry("100", "201", Inbound("wamid.wrong-pair", Recipient, "Wrong account"))
            }
        });
        using var json = JsonDocument.Parse(payload);
        var events = StudioWhatsAppWebhook.Parse(json.RootElement, settings)!;
        Assert.Equal(new[] { Options.Scope, Second.Scope }, events.Select(e => e.Scope));
        await f.Inbound.EnqueueAsync(events, default);
        await f.Inbound.EnqueueAsync(events, default);
        Assert.True(await f.Inbound.ProcessNextAsync(default));
        Assert.True(await f.Inbound.ProcessNextAsync(default));
        Assert.False(await f.Inbound.ProcessNextAsync(default));

        var first = f.Studio.GetConversations(null).Single(c => c.Messages.Single().Body == "First line");
        var second = f.Studio.GetConversations(null).Single(c => c.Messages.Single().Body == "Second line");
        Assert.NotEqual(first.Id, second.Id);
        Assert.Equal(WorkflowRules.UnassignedWorkspaceId, first.WorkspaceId);
        Assert.Equal(f.SecondWorkspace, second.WorkspaceId);
        var firstLineStaff = f.GrantUnassignedReply();
        Assert.Equal("100", Assert.Single(conversations.ComposeOptions(firstLineStaff)).PhoneNumberId);
        Assert.Equal(first.Id, conversations.Start(new(Recipient), firstLineStaff));
        Assert.Throws<UnauthorizedAccessException>(() => conversations.Start(new(Recipient, "101"), firstLineStaff));
        Assert.Equal(second.Id, conversations.Start(new(Recipient), f.Administrator));
        Assert.Equal(first.Id, conversations.Start(new(Recipient, "100"), f.Administrator));
        Assert.Throws<UnauthorizedAccessException>(() => conversations.Start(new(Recipient, "101"), f.Other));
        Assert.Throws<WhatsAppDispatchException>(() => conversations.Start(new(Unknown), f.Administrator));

        foreach (var (conversation, sender, token) in new[]
        {
            (first, Options, "fixture-access-token"), (second, Second, "fixture-second-token")
        })
        {
            Guid delivery = Guid.NewGuid();
            var request = new AddMessageRequest("Reply", false, RequestId: delivery, ReplyToMessageId: conversation.Messages.Single().Id);
            Assert.Equal(200, ((IStatusCodeHttpResult)conversations.Queue(conversation, request, f.Administrator)).StatusCode);
            var queued = f.Outbox.GetDelivery(delivery)!;
            Assert.Equal(sender.PhoneNumberId, queued.FromAddress);
            var metadata = JsonSerializer.Deserialize<Dictionary<string, string>>(queued.DeliveryMetadata)!;
            Assert.Equal(sender.Scope, metadata["WhatsApp.Scope"]);
            var recipient = new MessageRecipient("fixture", "Fixture", Mobile: Recipient);
            using var provider = new FakeMeta(sender.PhoneNumberId, token);
            var transport = new StudioWhatsAppChannel(settings, conversations, f.Database, provider, new TestSecrets());
            var wrongScope = sender == Options ? Second.Scope : Options.Scope;

            await Assert.ThrowsAsync<WhatsAppDispatchException>(() => transport.DispatchAsync(recipient,
                new() { Body = queued.Body, Metadata = new Dictionary<string, string>(metadata) { ["WhatsApp.Scope"] = wrongScope } },
                delivery, default));
            Assert.Equal(0, provider.Submissions);

            var accepted = await transport.DispatchAsync(recipient, new() { Body = queued.Body, Metadata = metadata }, delivery, default);
            Assert.Equal("wamid.reply", accepted.ProviderId);
            Assert.Equal(1, provider.Submissions);

            await f.Inbound.EnqueueAsync([new(sender.Scope, "status:wamid.reply:read", "status", Recipient,
                JsonSerializer.SerializeToElement(new { id = "wamid.reply", status = "read" }))], default);
            Assert.True(await f.Inbound.ProcessNextAsync(default));
            Assert.Equal("Read", f.Outbox.GetDelivery(delivery)!.Status);
        }
    }

    [StudioPostgresFact]
    public async Task ReceivedImageUsesTheExistingAttachmentStoreAndRecoversAnOlderMessage()
    {
        var settings = new StudioWhatsAppSettings([Options, Second]);
        await using var fixture = await Fixture.Create(settings);
        fixture.ImageProvider.ExpectedPhoneNumberId = Second.PhoneNumberId;
        fixture.ImageProvider.ExpectedAccessToken = "fixture-second-token";
        using var webhook = JsonDocument.Parse(Envelope("101", "201", Image("wamid.image")));
        await fixture.Inbound.EnqueueAsync(StudioWhatsAppWebhook.Parse(webhook.RootElement, settings)!, default);
        fixture.ImageProvider.Unavailable = true;
        Assert.True(await fixture.Inbound.ProcessNextAsync(default));

        var conversation = Assert.Single(fixture.Studio.GetConversations(null));
        var message = Assert.Single(conversation.Messages);
        Assert.Equal("Here is the reference", message.Body);
        Assert.Empty(fixture.Attachments.GetForConversation(conversation.Id));

        fixture.SimulateCompletedImageFromEarlierRelease(message.Id);
        fixture.ImageProvider.Unavailable = false;
        fixture.Inbound.Maintain();
        Assert.True(await fixture.Inbound.ProcessNextAsync(default));
        Assert.False(await fixture.Inbound.ProcessNextAsync(default));

        var attachment = Assert.Single(fixture.Attachments.GetForConversation(conversation.Id));
        Assert.Equal("Image.png", attachment.FileName);
        Assert.Equal("image/png", attachment.ContentType);
        Assert.Equal(FakeImageProvider.ImageBytes.Length, attachment.Size);
        Assert.Equal(attachment.Id, fixture.LinkedAttachment(message.Id));
        await using var read = await fixture.Attachments.OpenReadAsync(attachment);
        using var bytes = new MemoryStream();
        await read.CopyToAsync(bytes);
        Assert.Equal(FakeImageProvider.ImageBytes, bytes.ToArray());
        Assert.Single(fixture.Studio.GetConversation(conversation.Id)!.Messages);

        await fixture.Inbound.EnqueueAsync(StudioWhatsAppWebhook.Parse(webhook.RootElement, settings)!, default);
        fixture.Inbound.Maintain();
        Assert.False(await fixture.Inbound.ProcessNextAsync(default));
        Assert.Equal(2, fixture.ImageProvider.Lookups);
        Assert.Single(fixture.Attachments.GetForConversation(conversation.Id));
    }

    [StudioPostgresFact]
    public async Task ImageHashMismatchDoesNotStoreAnAttachmentOrHideTheMessage()
    {
        await using var fixture = await Fixture.Create();
        fixture.ImageProvider.Corrupt = true;
        using var webhook = JsonDocument.Parse(Envelope("100", "200", Image("wamid.badimage")));
        await fixture.Inbound.EnqueueAsync(StudioWhatsAppWebhook.Parse(webhook.RootElement, Settings)!, default);

        Assert.True(await fixture.Inbound.ProcessNextAsync(default));
        var conversation = Assert.Single(fixture.Studio.GetConversations(null));
        Assert.Single(conversation.Messages);
        Assert.Empty(fixture.Attachments.GetForConversation(conversation.Id));
        Assert.Equal("ImageRejected", fixture.EventFailure("message:wamid.badimage"));
        Assert.False(await fixture.Inbound.ProcessNextAsync(default));
    }

    private static object Image(string id) => new
    {
        id, from = Recipient.TrimStart('+'), type = "image",
        image = new { id = "300", mime_type = "image/png", sha256 = FakeImageProvider.Checksum, caption = "Here is the reference" }
    };

    private sealed class Fixture : IAsyncDisposable
    {
        private readonly CrmFixture crm;
        private readonly DirectoryInfo storage = Directory.CreateTempSubdirectory("studio-wa-media-");
        public StudioDatabase Database => crm.Db;
        public Guid SecondWorkspace => crm.OtherWorkspace;
        public StudioStore Studio { get; }
        public StudioInquiryAssociations Associations { get; }
        public OutboundEmailStore Outbox { get; }
        public StudioWhatsAppConversations Conversations { get; }
        public StudioWhatsAppInbound Inbound { get; }
        public AttachmentStore Attachments { get; }
        public StudioWhatsAppImages Images { get; }
        public FakeImageProvider ImageProvider { get; } = new();
        public ClaimsPrincipal Administrator { get; } = CrmFixture.User("admin", administrator: true);
        public ClaimsPrincipal Other { get; } = CrmFixture.User("outside");

        private Fixture(CrmFixture crm, StudioWhatsAppSettings settings)
        {
            this.crm = crm;
            var workspaces = new WorkspaceStore(Database);
            Studio = new(Database, workspaces);
            Associations = new(Database, Studio, new(Database), new(Database));
            StudioMessageAttachmentStore.EnsureSchema(Database);
            StudioUnifiedMessaging.EnsureSchema(Database);
            Associations.EnsureSchema();
            Outbox = new(Database, workspaces);
            Conversations = new(Database, settings, Studio, workspaces, new(Database), new(Database));
            Attachments = new(new MediaEnvironment(storage.FullName), new ConfigurationBuilder().Build(),
                Database, new LocalFileStorage(storage.FullName));
            Images = new(ImageProvider, new TestSecrets(), Attachments, Database);
            Inbound = new(Database, settings, Conversations, Images);
            crm.Sql("create or replace function studio_client_reminder_dispatchable(uuid) returns boolean language sql as 'select false'");
        }

        public static async Task<Fixture> Create(StudioWhatsAppSettings? settings = null)
        {
            var crm = await CrmFixture.Create();
            try { return new(crm, settings ?? Settings); }
            catch
            {
                await crm.DisposeAsync();
                throw;
            }
        }

        public ClaimsPrincipal GrantUnassignedReply()
        {
            crm.Sql("""
                insert into studio_workspace_members(workspace_id,user_name,display_name,is_active,access_workspace,can_view,reply_requester,created_at_utc,updated_at_utc)
                values($1,'first-line','First line',true,true,true,true,now(),now())
                """, WorkflowRules.UnassignedWorkspaceId);
            return CrmFixture.User("first-line");
        }

        public long Count(string table) => (long)crm.Scalar("select count(*) from " + table)!;

        public void MoveEnquiryToBusinessWorkspace(Guid conversation) =>
            crm.Sql("update studio_conversations set workspace_id=$2 where id=$1", conversation, crm.Workspace);

        public void SimulateLegacyWebhookNamespace() =>
            crm.Sql("update studio_whatsapp_events set provider_scope='Test:'||substr(provider_scope,6)");

        public void SimulateCompletedImageFromEarlierRelease(Guid messageId)
        {
            crm.Sql("update studio_whatsapp_events set state='Complete',completed_at=now() where kind='message'");
            crm.Sql("update studio_messages set body='WhatsApp image (open in WhatsApp). Here is the reference' where id=$1", messageId);
        }

        public Guid LinkedAttachment(Guid messageId) => (Guid)crm.Scalar(
            "select (metadata->>'attachmentId')::uuid from studio_whatsapp_messages where message_id=$1", messageId)!;

        public string? EventFailure(string eventKey) => crm.Scalar(
            "select failure_code from studio_whatsapp_events where event_key=$1 and state='Failed'", eventKey) as string;

        public async ValueTask DisposeAsync()
        {
            await crm.DisposeAsync();
            ImageProvider.Dispose();
            storage.Delete(recursive: true);
        }

    }

    private static object Inbound(string id, string from, string body) => new
    {
        id, from = from.TrimStart('+'), timestamp = DateTimeOffset.UtcNow.ToUnixTimeSeconds().ToString(System.Globalization.CultureInfo.InvariantCulture),
        type = "text", text = new { body }
    };

    private static string Envelope(string phone, string account, params object[] messages) => JsonSerializer.Serialize(new
    {
        @object = "whatsapp_business_account", entry = new[] { Entry(phone, account, messages) }
    });

    private static object Entry(string phone, string account, params object[] messages) => new
    {
        id = account, changes = new[] { Change(phone, messages) }
    };

    private static object Change(string phone, params object[] messages) => new
    {
        field = "messages",
        value = new { messaging_product = "whatsapp", metadata = new { phone_number_id = phone }, messages }
    };

    private static string Signature(byte[] raw) => "sha256=" + Convert.ToHexString(HMACSHA256.HashData(Encoding.UTF8.GetBytes(AppSecret), raw)).ToLowerInvariant();

    private static async Task<HttpStatusCode> Post(HttpClient client, string raw, bool valid = true)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, "/api/webhooks/whatsapp") { Content = new StringContent(raw, Encoding.UTF8, "application/json") };
        request.Headers.Add("X-Hub-Signature-256", Signature(Encoding.UTF8.GetBytes(valid ? raw : raw + " ")));
        using var response = await client.SendAsync(request);
        return response.StatusCode;
    }

    private sealed class TestSecrets : ISecretProvider, IChannelSecretResolver
    {
        public Task<string?> GetAsync(string name, CancellationToken token = default) => Task.FromResult<string?>(name switch
        {
            "messaging/whatsapp/verify-token" => Verify,
            "messaging/whatsapp/app-secret" => AppSecret,
            "messaging/whatsapp/second-access-token" => "fixture-second-token",
            _ => "fixture-access-token"
        });
        public async Task<string> GetRequiredAsync(string name, CancellationToken token = default) => (await GetAsync(name, token))!;
        public Task<string?> GetSecretAsync(string name, CancellationToken cancellationToken = default) => GetAsync(name, cancellationToken);
    }

    private sealed class MediaEnvironment(string path) : IWebHostEnvironment
    {
        public string ApplicationName { get; set; } = "Studio WhatsApp tests";
        public string EnvironmentName { get; set; } = "Test";
        public string ContentRootPath { get; set; } = path;
        public string WebRootPath { get; set; } = path;
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
        public IFileProvider WebRootFileProvider { get; set; } = new NullFileProvider();
    }

    private sealed class FakeImageProvider : HttpMessageHandler, IHttpClientFactory
    {
        public static byte[] ImageBytes { get; } = Convert.FromBase64String(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aAZsAAAAASUVORK5CYII=");
        public static string Checksum => Convert.ToBase64String(SHA256.HashData(ImageBytes));
        public int Lookups { get; private set; }
        public string ExpectedPhoneNumberId { get; set; } = "100";
        public string ExpectedAccessToken { get; set; } = "fixture-access-token";
        public bool Unavailable { get; set; }
        public bool Corrupt { get; set; }
        public HttpClient CreateClient(string name) => new(this, disposeHandler: false);

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Assert.Equal(ExpectedAccessToken, request.Headers.Authorization!.Parameter);
            if (request.RequestUri!.Host == "graph.facebook.com")
            {
                Assert.Equal($"/v23.0/300?phone_number_id={ExpectedPhoneNumberId}", request.RequestUri.PathAndQuery);
                Lookups++;
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = JsonContent.Create(new
                    {
                        id = "300", url = $"https://lookaside.fbsbx.com/images/?version={Lookups}",
                        mime_type = "image/png", file_size = ImageBytes.Length,
                        sha256 = Convert.ToHexString(SHA256.HashData(ImageBytes))
                    })
                });
            }

            Assert.Equal("lookaside.fbsbx.com", request.RequestUri.Host);
            if (Unavailable) return Task.FromResult(new HttpResponseMessage(HttpStatusCode.ServiceUnavailable));
            var bytes = ImageBytes.ToArray();
            if (Corrupt) bytes[8] ^= 1;
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new ByteArrayContent(bytes)
                {
                    Headers = { ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("image/png") }
                }
            });
        }
    }

    private sealed class FakeMeta(string phoneNumberId = "100", string accessToken = "fixture-access-token") : HttpMessageHandler, IHttpClientFactory
    {
        public int Submissions { get; private set; }
        public string Body { get; private set; } = "";
        public HttpClient CreateClient(string name) => new(this, disposeHandler: false);
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Assert.Equal($"/v23.0/{phoneNumberId}/messages", request.RequestUri!.AbsolutePath);
            Assert.Equal(accessToken, request.Headers.Authorization!.Parameter);
            Body = await request.Content!.ReadAsStringAsync(cancellationToken);
            Submissions++;
            return new(HttpStatusCode.OK) { Content = JsonContent.Create(new { messages = new[] { new { id = "wamid.reply" } } }) };
        }
    }
}
