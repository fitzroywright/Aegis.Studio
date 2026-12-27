using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Security.Claims;
using Aegis.Studio.Web.Crm;
using Aegis.Studio.Web.Email;
using Aegis.Studio.Web.Intake;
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
using Microsoft.Extensions.Logging.Abstractions;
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

    [StudioPostgresFact]
    public async Task PublicSiteAcknowledgmentLossReplaysWithoutDuplicatingConversationMessages()
    {
        await using var fixture = await Fixture.Create();
        PublicSiteSyncStatus.EnsureSchema(fixture.Database);
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["PublicSite:BaseUrl"] = "https://whatsapp-fixture.example.test",
            ["PublicSite:IntegrationToken"] = Convert.ToHexString(RandomNumberGenerator.GetBytes(32))
        }).Build();
        using var document = JsonDocument.Parse(Envelope("100", "200", Inbound("wamid.publicsite-replay", Recipient, "Fixture message")));
        var id = Guid.NewGuid();
        bool interrupted = true;
        using var site = new PublicSiteClient(configuration, new ExchangeHandler(async request =>
        {
            if (request.Method == HttpMethod.Get)
                return new HttpResponseMessage(HttpStatusCode.OK) { Content = JsonContent.Create(new
                {
                    accountIds = new[] { "200" }, hasMore = false,
                    items = new[] { new { id, accountId = "200", phoneNumberId = "100", kind = "message",
                        attempts = 0, envelope = document.RootElement } }
                }) };
            Assert.EndsWith($"/{id:D}/ack", request.RequestUri!.AbsolutePath);
            var body = await request.Content!.ReadFromJsonAsync<JsonElement>();
            Assert.Equal("imported", body.GetProperty("disposition").GetString());
            Assert.Equal(1, fixture.Count("studio_whatsapp_events"));
            if (interrupted) throw new HttpRequestException("Fixture acknowledgment interruption");
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = JsonContent.Create(new { state = "Acknowledged" }) };
        }));
        StudioWhatsAppPublicSiteWorker Worker() => new(configuration, Settings, fixture.Inbound, fixture.Database,
            NullLogger<StudioWhatsAppPublicSiteWorker>.Instance);
        await Assert.ThrowsAsync<HttpRequestException>(() => Worker().SynchronizeAsync(site, default));
        Assert.True(await fixture.Inbound.ProcessNextAsync(default));
        interrupted = false;
        await Worker().SynchronizeAsync(site, default);
        Assert.False(await fixture.Inbound.ProcessNextAsync(default));
        Assert.Equal(1, fixture.Count("studio_whatsapp_messages"));
        Assert.Equal(1, fixture.Count("studio_messages"));
    }

    private sealed class ExchangeHandler(Func<HttpRequestMessage, Task<HttpResponseMessage>> send) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            => send(request);
    }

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
        var transport = new StudioWhatsAppChannel(Settings, conversations, db, fake, new TestSecrets(), new(db, new ConfigurationBuilder().Build()));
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

        long providerTime = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        async Task ApplyStatus(string state, int offset)
        {
            await inbound.EnqueueAsync([new(Options.Scope, $"status:{state}:{offset}", "status", Recipient, JsonSerializer.SerializeToElement(new
            {
                id = "wamid.reply", status = state,
                timestamp = (providerTime + offset).ToString(System.Globalization.CultureInfo.InvariantCulture)
            }))], default);
            Assert.True(await inbound.ProcessNextAsync(default));
        }

        await ApplyStatus("failed", 0);
        await ApplyStatus("sent", 1);
        Assert.Equal("Failed", f.Outbox.GetDelivery(key)!.Status);
        await ApplyStatus("read", 2);
        foreach (string state in new[] { "delivered", "sent", "failed" }) await ApplyStatus(state, 3);
        Assert.Equal("Read", f.Outbox.GetDelivery(key)!.Status);
    }

    [StudioPostgresFact]
    public async Task EmailEnquiryCanStartWhatsAppWithItsClientAndAnApprovedTemplate()
    {
        await using var f = await Fixture.Create();
        Guid clientId = new CrmStore(f.Database, f.Administrator).Save(null,
            new("Email customer", Email: "customer@example.test", Phone: Recipient));
        Guid emailId = f.CreateEmailEnquiry(clientId);
        var input = new StudioWhatsAppConversations.StartRequest(Recipient, OriginConversationId: emailId);

        Assert.Throws<UnauthorizedAccessException>(() => f.Conversations.Compose(input, f.Other));
        Assert.Equal(Recipient, f.Conversations.Compose(input, f.Administrator).Number);
        Assert.Throws<ArgumentException>(() => f.Conversations.Start(input with { Number = Unknown }, f.Administrator));
        Guid whatsappId = f.Conversations.Start(input, f.Administrator);
        Assert.NotEqual(emailId, whatsappId);
        Assert.Equal(whatsappId, f.Conversations.Start(input, f.Administrator));
        Assert.Equal("Email", f.Studio.GetConversation(emailId)!.Channel);
        var whatsapp = f.Studio.GetConversation(whatsappId)!;
        Assert.Equal("WhatsApp", whatsapp.Channel);
        Assert.Equal(f.Studio.GetConversation(emailId)!.WorkspaceId, whatsapp.WorkspaceId);
        Assert.Equal(clientId, f.Associations.Get(whatsappId, f.Administrator).ClientId);

        var freeText = f.Conversations.Queue(whatsapp, new("Free text", false, RequestId: Guid.NewGuid()), f.Administrator);
        Assert.Equal(StatusCodes.Status400BadRequest, Assert.IsAssignableFrom<IStatusCodeHttpResult>(freeText).StatusCode);
        Assert.Empty(f.Outbox.GetPending());
        var approved = f.Conversations.Queue(whatsapp,
            new("", false, RequestId: Guid.NewGuid(), WhatsAppTemplate: "hello_world", WhatsAppTemplateLanguage: "en_US"), f.Administrator);
        Assert.Equal(StatusCodes.Status200OK, Assert.IsAssignableFrom<IStatusCodeHttpResult>(approved).StatusCode);
        Assert.Equal(whatsappId, Assert.Single(f.Outbox.GetPending()).ConversationId);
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
            var transport = new StudioWhatsAppChannel(settings, conversations, f.Database, provider, new TestSecrets(), new(f.Database, new ConfigurationBuilder().Build()));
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
        Assert.Equal("MediaRejected", fixture.EventFailure("message:wamid.badimage"));
        Assert.False(await fixture.Inbound.ProcessNextAsync(default));
    }

    [Fact]
    public void MediaRequiresMatchingContentAndUsesSafeNames()
    {
        Assert.True(StudioWhatsAppMedia.Matches("%PDF-1.4\n%%EOF"u8.ToArray(), "application/pdf"));
        Assert.False(StudioWhatsAppMedia.Matches("<script>bad</script>"u8.ToArray(), "application/pdf"));
        Assert.Equal("Reference.pdf", StudioWhatsAppMedia.SafeName(@"../../Inbound\Reference.txt", "pdf", "document"));
        Assert.Equal("audio/ogg", StudioWhatsAppMedia.Describe("audio/ogg; codecs=opus")!.Mime);
    }

    [StudioPostgresFact]
    public async Task QueuedDocumentUploadsOnceAndChecksConversationOwnership()
    {
        await using var f = await Fixture.Create();
        using var webhook = JsonDocument.Parse(Envelope("100", "200", Inbound("wamid.upload", Recipient, "Please send the PDF.")));
        await f.Inbound.EnqueueAsync(StudioWhatsAppWebhook.Parse(webhook.RootElement, Settings)!, default);
        Assert.True(await f.Inbound.ProcessNextAsync(default));
        var thread = Assert.Single(f.Studio.GetConversations(null));
        var pdf = await f.Attachments.AddBytesAsync(thread.Id, "Quotation.pdf", "application/pdf",
            "%PDF-1.4\n%%EOF"u8.ToArray(), "External", "staff", default);
        var internalFile = await f.Attachments.AddBytesAsync(thread.Id, "Private.pdf", "application/pdf",
            "%PDF-1.4\n%%EOF"u8.ToArray(), "Internal", "staff", default);
        Guid id = Guid.NewGuid();
        var reply = new AddMessageRequest("The quotation is attached.", false, RequestId:id, WhatsAppAttachmentId:pdf.Id);
        Assert.Equal(400, ((IStatusCodeHttpResult)f.Conversations.Queue(thread, reply with
            { WhatsAppAttachmentId = internalFile.Id }, f.Administrator)).StatusCode);
        Assert.Equal(200, ((IStatusCodeHttpResult)f.Conversations.Queue(thread, reply, f.Administrator)).StatusCode);

        var queued = f.Outbox.GetDelivery(id)!;
        using var graph = new FakeMeta();
        var transport = new StudioWhatsAppChannel(Settings, f.Conversations, f.Database, graph, new TestSecrets(),
            new(f.Database, new ConfigurationBuilder().Build()), f.Images);
        MessageRequest request = new() { Body=queued.Body, Metadata=JsonSerializer.Deserialize<Dictionary<string,string>>(queued.DeliveryMetadata) };
        var destination = new MessageRecipient("customer","Customer",Mobile:Recipient);
        var receipt = await transport.DispatchAsync(destination, request, id, default);
        Assert.Equal(receipt, await transport.DispatchAsync(destination, request, id, default));
        Assert.Equal(1, graph.Uploads);
        Assert.Equal(1, graph.Submissions);
        using var submitted = JsonDocument.Parse(graph.Body);
        Assert.Equal("document", submitted.RootElement.GetProperty("type").GetString());
        var media = submitted.RootElement.GetProperty("document");
        Assert.Equal("Quotation.pdf", media.GetProperty("filename").GetString());
        Assert.Equal("991", media.GetProperty("id").GetString());
        Assert.Equal("The quotation is attached.", media.GetProperty("caption").GetString());
    }

    [StudioPostgresFact]
    public async Task ExpiredWindowAfterMediaUploadStopsDispatchBeforeBudgetReservation()
    {
        await using var f = await Fixture.Create();
        using var webhook = JsonDocument.Parse(Envelope("100", "200", Inbound("wamid.media-window", Recipient, "Please send the PDF.")));
        await f.Inbound.EnqueueAsync(StudioWhatsAppWebhook.Parse(webhook.RootElement, Settings)!, default);
        Assert.True(await f.Inbound.ProcessNextAsync(default));
        var thread = Assert.Single(f.Studio.GetConversations(null));
        var pdf = await f.Attachments.AddBytesAsync(thread.Id, "Quote.pdf", "application/pdf",
            "%PDF-1.4\n%%EOF"u8.ToArray(), "External", "staff", default);
        Guid id = Guid.NewGuid();
        var reply = new AddMessageRequest("Quote attached", false, RequestId: id, WhatsAppAttachmentId: pdf.Id);
        Assert.Equal(200, ((IStatusCodeHttpResult)f.Conversations.Queue(thread, reply, f.Administrator)).StatusCode);

        var queued = f.Outbox.GetDelivery(id)!;
        using var graph = new FakeMeta { AfterUpload = () => f.ExpireWindow(thread.Id) };
        var transport = new StudioWhatsAppChannel(Settings, f.Conversations, f.Database, graph, new TestSecrets(),
            new(f.Database, new ConfigurationBuilder().Build()), f.Images);
        var request = new MessageRequest { Body = queued.Body, Metadata = JsonSerializer.Deserialize<Dictionary<string, string>>(queued.DeliveryMetadata) };
        var exception = await Assert.ThrowsAsync<WhatsAppDispatchException>(() =>
            transport.DispatchAsync(new("customer", "Customer", Mobile: Recipient), request, id, default));
        Assert.Contains("24-hour", exception.Message);
        Assert.Equal(1, graph.Uploads);
        Assert.Equal(0, graph.Submissions);
        Assert.Equal(0, f.Count("studio_whatsapp_dispatch"));
        Assert.Equal(0, f.Count("studio_whatsapp_spending"));
    }

    [StudioPostgresFact]
    public async Task UncertainSharedSubmissionIsNeverSentAgain()
    {
        await using var f = await Fixture.Create();
        using var webhook = JsonDocument.Parse(Envelope("100", "200", Inbound("wamid.uncertain", Recipient, "Hello.")));
        await f.Inbound.EnqueueAsync(StudioWhatsAppWebhook.Parse(webhook.RootElement, Settings)!, default);
        Assert.True(await f.Inbound.ProcessNextAsync(default));
        var thread = Assert.Single(f.Studio.GetConversations(null));
        Guid id = Guid.NewGuid();
        var reply = new AddMessageRequest("Hello back", false, RequestId: id);
        Assert.Equal(200, ((IStatusCodeHttpResult)f.Conversations.Queue(thread, reply, f.Administrator)).StatusCode);

        var queued = f.Outbox.GetDelivery(id)!;
        using var graph = new FakeMeta { SubmissionStatus = HttpStatusCode.ServiceUnavailable };
        var transport = new StudioWhatsAppChannel(Settings, f.Conversations, f.Database, graph, new TestSecrets(),
            new(f.Database, new ConfigurationBuilder().Build()));
        var request = new MessageRequest { Body = queued.Body, Metadata = JsonSerializer.Deserialize<Dictionary<string, string>>(queued.DeliveryMetadata) };
        var recipient = new MessageRecipient("customer", "Customer", Mobile: Recipient);
        await Assert.ThrowsAsync<ExternalDeliveryOutcomeUnknownException>(() => transport.DispatchAsync(recipient, request, id, default));
        await Assert.ThrowsAsync<ExternalDeliveryOutcomeUnknownException>(() => transport.DispatchAsync(recipient, request, id, default));
        Assert.Equal(1, graph.Submissions);
        Assert.Equal(1, f.Count("studio_whatsapp_spending"));
    }

    [StudioPostgresFact]
    public async Task WorkflowDocumentsUseTheExistingWhatsAppConversationAndQueue()
    {
        await using var f = await Fixture.Create();
        Guid clientId = new CrmStore(f.Database, f.Administrator).Save(null, new("Quotation customer", Phone: Recipient));
        using var notification = JsonDocument.Parse(Envelope("100", "200", Inbound("wamid.quote", Recipient, "Please send it.")));
        await f.Inbound.EnqueueAsync(StudioWhatsAppWebhook.Parse(notification.RootElement, Settings)!, default);
        Assert.True(await f.Inbound.ProcessNextAsync(default));
        var conversation = Assert.Single(f.Studio.GetConversations(null));

        Guid id = Guid.NewGuid();
        var quote = new StudioWhatsAppConversations.WorkflowMessage(id, clientId, f.SecondWorkspace, null,
            "Quotation", "Quotation Q-01", "Please find the quotation attached.", "%PDF-1.4\n%%EOF"u8.ToArray(), "Q-01.pdf");
        Assert.Equal(id, await f.Conversations.QueueWorkflowAsync(quote, f.Administrator, default));
        Assert.Equal(id, await f.Conversations.QueueWorkflowAsync(quote, f.Administrator, default));
        var queued = Assert.Single(f.Outbox.GetPending());
        Assert.Equal(conversation.Id, queued.ConversationId);
        Assert.Equal("WhatsAppWorkflow", queued.Kind);
        Assert.Single(f.Attachments.GetForConversation(conversation.Id));
    }

    [StudioPostgresFact]
    public async Task MonthlyReservationsBlockPaidSendsAndAllowConfirmedFreeMessages()
    {
        await using var f = await Fixture.Create();
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string,string?>
        {
            ["Messaging:WhatsApp:Budget:MonthlyLimitUsd"] = "0.10",
            ["Messaging:WhatsApp:Budget:Rates:0:Category"] = "utility",
            ["Messaging:WhatsApp:Budget:Rates:0:Prefix"] = "+1876",
            ["Messaging:WhatsApp:Budget:Rates:0:EffectiveFrom"] = "2025-07-01",
            ["Messaging:WhatsApp:Budget:Rates:0:Usd"] = "0.06",
            ["Messaging:WhatsApp:Budget:Rates:1:Category"] = "utility",
            ["Messaging:WhatsApp:Budget:Rates:1:Prefix"] = "*",
            ["Messaging:WhatsApp:Budget:Rates:1:EffectiveFrom"] = "2025-07-01",
            ["Messaging:WhatsApp:Budget:Rates:1:Usd"] = "0.25"
        }).Build();
        var budget = new StudioWhatsAppBudget(f.Database, config);
        Guid first = Guid.NewGuid();
        void Reserve(Guid id, bool free = false)
        {
            using var c = f.Database.OpenConnection();
            using var tx = c.BeginTransaction();
            budget.Reserve(c, tx, id, Options.Scope, Recipient, "utility", freeEntryUntil:free ? DateTimeOffset.UtcNow.AddMinutes(1) : null);
            tx.Commit();
        }
        Reserve(first);
        using (var report = JsonDocument.Parse(JsonSerializer.Serialize(budget.Summary())))
        {
            Assert.Equal(0.06m, report.RootElement.GetProperty("Reserved").GetDecimal());
            Assert.Equal(50, report.RootElement.GetProperty("warningPercent").GetInt32());
        }
        Assert.Throws<WhatsAppDispatchException>(() => Reserve(Guid.NewGuid()));
        Reserve(Guid.NewGuid(), free:true);
        using (var c = f.Database.OpenConnection())
        using (var tx = c.BeginTransaction())
        {
            StudioWhatsAppBudget.Observe(c, tx, first, Options.Scope, "Delivered", JsonSerializer.SerializeToElement(
                new { billable = false, category = "utility", type = "free_entry_point" }));
            tx.Commit();
        }
        Reserve(Guid.NewGuid());
        Assert.Equal(3L, f.Count("studio_whatsapp_spending"));
    }

    [StudioPostgresFact]
    public async Task HundredDollarBudgetSerializesConcurrentReservationsAtTheLimit()
    {
        await using var f = await Fixture.Create();
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string,string?>
        {
            ["Messaging:WhatsApp:Budget:Rates:0:Category"] = "utility",
            ["Messaging:WhatsApp:Budget:Rates:0:Prefix"] = "+1876",
            ["Messaging:WhatsApp:Budget:Rates:0:EffectiveFrom"] = "2025-07-01",
            ["Messaging:WhatsApp:Budget:Rates:0:Usd"] = "0.01"
        }).Build();
        var budget = new StudioWhatsAppBudget(f.Database, config);
        var now = DateTimeOffset.UtcNow;
        var firstDay = new DateTimeOffset(now.Year, now.Month, 1, 0, 0, 0, TimeSpan.Zero);
        var month = DateOnly.FromDateTime(firstDay.UtcDateTime);
        budget.RecordBilling(Options.Scope, month.AddMonths(-1), firstDay, 100m, "fixture-admin");
        void Check(decimal committed, int warning)
        {
            var report = JsonSerializer.SerializeToElement(budget.Summary());
            Assert.Equal(100m, report.GetProperty("monthlyLimit").GetDecimal());
            Assert.Equal(committed, report.GetProperty("Committed").GetDecimal());
            Assert.Equal(warning, report.GetProperty("warningPercent").GetInt32());
        }
        void Bill(decimal usd) => budget.RecordBilling(Options.Scope, month, now, usd, "fixture-admin");
        Guid Reserve(DateTimeOffset? freeEntryUntil = null)
        {
            using var c = f.Database.OpenConnection();
            using var tx = c.BeginTransaction();
            Guid id = Guid.NewGuid();
            budget.Reserve(c, tx, id, Options.Scope, Recipient, "utility", freeEntryUntil: freeEntryUntil);
            tx.Commit();
            return id;
        }

        Check(0m, 0);
        foreach (var (usd, warning) in new[] { (50m, 50), (75m, 75), (90m, 90), (99.99m, 90) })
        {
            Bill(usd);
            Check(usd, warning);
        }
        using var start = new Barrier(2);
        Task<Guid?> Submit() => Task.Run<Guid?>(() =>
        {
            Assert.True(start.SignalAndWait(TimeSpan.FromSeconds(10)));
            try { return Reserve(); }
            catch (WhatsAppDispatchException) { return null; }
        });
        Guid accepted = Assert.Single((await Task.WhenAll(Submit(), Submit())).OfType<Guid>());
        Check(100m, 100);
        using (var c = f.Database.OpenConnection())
        using (var tx = c.BeginTransaction())
        {
            StudioWhatsAppBudget.Observe(c, tx, accepted, Options.Scope, "Failed", default);
            tx.Commit();
        }
        Check(99.99m, 90);
        Bill(100m);
        Check(100m, 100);
        Assert.Throws<WhatsAppDispatchException>(() => Reserve());
        Reserve(now.AddMinutes(1));
        Bill(100.01m);
        Check(100.01m, 100);
        Assert.Throws<WhatsAppDispatchException>(() => Reserve());
    }

    [StudioPostgresFact]
    public async Task StaffNotificationsUseTheSameOutboxAndBudget()
    {
        var sender = Options with { Templates = [new("staff_notice", "en_US", 1, "utility")] };
        var settings = new StudioWhatsAppSettings([sender]);
        await using var f = await Fixture.Create(settings);
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string,string?>
        {
            ["Messaging:WhatsApp:StaffTemplateName"] = "staff_notice",
            ["Messaging:WhatsApp:Budget:Rates:0:Category"] = "utility",
            ["Messaging:WhatsApp:Budget:Rates:0:Prefix"] = "+1876",
            ["Messaging:WhatsApp:Budget:Rates:0:EffectiveFrom"] = "2025-07-01",
            ["Messaging:WhatsApp:Budget:Rates:0:Usd"] = "0.04"
        }).Build();
        Guid notification=Guid.NewGuid();
        using (var connection=f.Database.OpenConnection())
        {
            using var profile = new Npgsql.NpgsqlCommand("""
              insert into studio_user_profiles(id,user_name,display_name,email_enabled,in_app_enabled,slack_enabled,teams_enabled,
                whatsapp_enabled,whatsapp_mobile,new_workspace_message,job_assigned,booking_changed,payment_changed,job_status_changed,
                mentions_and_replies,delivery_mode,created_at_utc,updated_at_utc)
              values(gen_random_uuid(),'operator','Operator',false,true,false,false,true,$1,false,true,false,false,false,false,'Immediate',now(),now())
              """, connection);
            StudioUnifiedMessaging.Add(profile, Recipient);
            profile.ExecuteNonQuery();
            using var pending = new Npgsql.NpgsqlCommand("""
              insert into studio_notifications(id,user_name,channel,event_type,subject,body,status,destination,created_at_utc)
              values($1,'operator','WhatsApp','Assignment','New job','Review your job.','Pending',$2,now())
              """, connection);
            StudioUnifiedMessaging.Add(pending, notification, Recipient);
            pending.ExecuteNonQuery();
        }
        using var graph = new FakeMeta();
        var transport = new StudioWhatsAppChannel(settings, f.Conversations, f.Database, graph, new TestSecrets(), new(f.Database, config));
        Assert.True(transport.QueueStaff(notification, "operator", Recipient, "New job", "Review your job.", config));
        Assert.True(transport.QueueStaff(notification, "operator", Recipient, "New job", "Review your job.", config));
        Assert.Null(f.Outbox.ClaimNext(["WhatsApp"], Guid.NewGuid(), whatsappSimulationOnly:true));
        var lease = Guid.NewGuid();
        var delivery = f.Outbox.ClaimNext(["WhatsApp"], lease)!;
        Assert.Equal(notification, delivery.Id);
        var receipt = await transport.DispatchAsync(new("operator","Operator",Mobile:Recipient),
            new() { Body=delivery.Body, Metadata=JsonSerializer.Deserialize<Dictionary<string,string>>(delivery.DeliveryMetadata) },
            delivery.Id, default);
        f.Outbox.MarkWhatsAppAccepted(delivery.Id, lease, receipt.ProviderId);
        Assert.Equal("Sent", f.Outbox.GetDelivery(notification)!.Status);
        Assert.Equal(1L, f.Count("studio_whatsapp_spending"));
        Assert.Contains("staff_notice", graph.Body);
    }

    [StudioPostgresFact]
    public async Task SimulatedConversationUsesTheInboxAndCannotReachGraph()
    {
        var sender = StudioWhatsAppSimulator.Sender;
        var settings = new StudioWhatsAppSettings([Options, sender]);
        await using var f = await Fixture.Create(settings);
        string participant = Assert.Single(sender.AllowedParticipants);
        var item = new WhatsAppEvent(sender.Scope, "message:wamid.simulated.test", "message", participant,
            JsonSerializer.SerializeToElement(new { message = Inbound("wamid.simulated.test", participant, "Synthetic enquiry") }));
        await f.Inbound.EnqueueAsync([item, item], default);
        Assert.True(await f.Inbound.ProcessNextAsync(default));
        Assert.False(await f.Inbound.ProcessNextAsync(default));
        var thread = Assert.Single(f.Studio.GetConversations(null));
        Assert.Contains("Simulated", thread.Subject);
        Assert.Throws<ArgumentException>(() => f.Conversations.Start(new(Recipient, OriginConversationId: thread.Id), f.Administrator));
        var absentFixture = new WhatsAppEvent(sender.Scope, "message:wamid.simulated.media", "message", participant,
            JsonSerializer.SerializeToElement(new { message = Image("wamid.simulated.media") }));
        await f.Inbound.EnqueueAsync([absentFixture], default);
        Assert.True(await f.Inbound.ProcessNextAsync(default));
        Assert.Empty(f.Attachments.GetForConversation(thread.Id));
        Assert.Equal(0, f.ImageProvider.Requests);
        Assert.False(await f.Inbound.ProcessNextAsync(default));
        var reply = new AddMessageRequest("Synthetic reply", false, RequestId:Guid.NewGuid());
        Assert.Equal(200, ((IStatusCodeHttpResult)f.Conversations.Queue(thread, reply, f.Administrator)).StatusCode);
        var queued = f.Outbox.GetDelivery(reply.RequestId!.Value)!;
        using var graph = new FakeMeta();
        var channel = new StudioWhatsAppChannel(settings, f.Conversations, f.Database, graph, new TestSecrets(),
            new(f.Database, new ConfigurationBuilder().Build()));
        var receipt = await channel.DispatchAsync(new("simulation","Simulation",Mobile:participant),
            new() { Body=queued.Body, Metadata=JsonSerializer.Deserialize<Dictionary<string,string>>(queued.DeliveryMetadata) },
            queued.Id, default);
        Assert.StartsWith("wamid.simulated.", receipt.ProviderId);
        Assert.Equal(0, graph.Submissions);
        Assert.Equal(0, graph.Uploads);
    }

    [StudioWhatsAppVoiceFact]
    public async Task VoiceNotePreservesOpusAndStoresAnMp3AndDuration()
    {
        string codec = Environment.GetEnvironmentVariable("STUDIO_TEST_WHATSAPP_CODECS")!;
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string,string?>
        {
            ["Messaging:WhatsApp:FFmpegPath"] = Path.Combine(codec, "ffmpeg"),
            ["Messaging:WhatsApp:FFprobePath"] = Path.Combine(codec, "ffprobe")
        }).Build();
        var sender = StudioWhatsAppSimulator.Sender;
        var participant = Assert.Single(sender.AllowedParticipants);
        var settings = new StudioWhatsAppSettings([sender]);
        await using var f = await Fixture.Create(settings, new StudioWhatsAppAudio(configuration));
        byte[] voice = await File.ReadAllBytesAsync(Path.Combine(codec,"silence.ogg"));
        var item = new WhatsAppEvent(sender.Scope, "message:wamid.voice", "message", participant,
            JsonSerializer.SerializeToElement(new
            {
                message = new { id="wamid.voice", from=participant[1..], type="audio", audio=new { id="1", mime_type="audio/ogg", voice=true } },
                simulationMedia=Convert.ToBase64String(voice)
            }));
        await f.Inbound.EnqueueAsync([item], default);
        Assert.True(await f.Inbound.ProcessNextAsync(default));
        Assert.False(await f.Inbound.ProcessNextAsync(default));
        var thread = Assert.Single(f.Studio.GetConversations(null));
        var files = f.Attachments.GetForConversation(thread.Id);
        var original = Assert.Single(files, file => file.ContentType=="audio/ogg");
        var mp3 = Assert.Single(files, file => file.ContentType=="audio/mpeg");
        Assert.Equal(voice.Length, original.Size);
        Assert.Equal(mp3.Id, f.LinkedAttachment(thread.Messages.Single().Id));
        var reencoded = await f.Images.LoadOutboundAsync(mp3.Id, thread.Id, voice:true, default);
        Assert.Equal("audio/ogg", reencoded.Format.Mime);
        Assert.True(StudioWhatsAppMedia.Matches(reencoded.Bytes, "audio/ogg"));
        Assert.InRange(f.LinkedDuration(thread.Messages.Single().Id), 0.25, 2.0);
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
        public StudioWhatsAppMedia Images { get; }
        public FakeImageProvider ImageProvider { get; } = new();
        public ClaimsPrincipal Administrator { get; } = CrmFixture.User("admin", administrator: true);
        public ClaimsPrincipal Other { get; } = CrmFixture.User("outside");

        private Fixture(CrmFixture crm, StudioWhatsAppSettings settings, StudioWhatsAppAudio? audio)
        {
            this.crm = crm;
            var workspaces = new WorkspaceStore(Database);
            Studio = new(Database, workspaces);
            Associations = new(Database, Studio, new(Database), new(Database));
            StudioMessageAttachmentStore.EnsureSchema(Database);
            StudioUnifiedMessaging.EnsureSchema(Database);
            Associations.EnsureSchema();
            Outbox = new(Database, workspaces);
            Attachments = new(new MediaEnvironment(storage.FullName), new ConfigurationBuilder().Build(),
                Database, new LocalFileStorage(storage.FullName));
            Conversations = new(Database, settings, Studio, workspaces, new(Database), new(Database), attachments: Attachments);
            Images = new(ImageProvider, new TestSecrets(), Attachments, Database, audio);
            Inbound = new(Database, settings, Conversations, Images);
            crm.Sql("create or replace function studio_client_reminder_dispatchable(uuid) returns boolean language sql as 'select false'");
        }

        public static async Task<Fixture> Create(StudioWhatsAppSettings? settings = null, StudioWhatsAppAudio? audio = null)
        {
            var crm = await CrmFixture.Create();
            try { return new(crm, settings ?? Settings, audio); }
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

        public void ExpireWindow(Guid conversation) =>
            crm.Sql("update studio_whatsapp_contacts set last_inbound_at=now()-interval '25 hours' where conversation_id=$1", conversation);

        public Guid CreateEmailEnquiry(Guid client)
        {
            Guid id = Guid.NewGuid();
            crm.Sql("""
                insert into studio_conversations(id,workspace_id,subject,contact_name,contact_address,channel,created_at_utc,client_id)
                values($1,$2,'Email enquiry','Email customer','customer@example.test','Email',now(),$3)
                """, id, crm.Workspace, client);
            return id;
        }

        public void SimulateLegacyWebhookNamespace() =>
            crm.Sql("update studio_whatsapp_events set provider_scope='Test:'||substr(provider_scope,6)");

        public void SimulateCompletedImageFromEarlierRelease(Guid messageId)
        {
            crm.Sql("update studio_whatsapp_events set state='Complete',completed_at=now() where kind='message'");
            crm.Sql("update studio_messages set body='WhatsApp image (open in WhatsApp). Here is the reference' where id=$1", messageId);
        }

        public Guid LinkedAttachment(Guid messageId) => (Guid)crm.Scalar(
            "select (metadata->>'attachmentId')::uuid from studio_whatsapp_messages where message_id=$1", messageId)!;

        public double LinkedDuration(Guid messageId) => (double)crm.Scalar(
            "select (metadata->>'durationSeconds')::double precision from studio_whatsapp_messages where message_id=$1", messageId)!;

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
        public int Requests { get; private set; }
        public int Lookups { get; private set; }
        public string ExpectedPhoneNumberId { get; set; } = "100";
        public string ExpectedAccessToken { get; set; } = "fixture-access-token";
        public bool Unavailable { get; set; }
        public bool Corrupt { get; set; }
        public HttpClient CreateClient(string name) => new(this, disposeHandler: false);

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Requests++;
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
        public Action? AfterUpload { get; init; }
        public HttpStatusCode SubmissionStatus { get; init; } = HttpStatusCode.OK;
        public int Submissions { get; private set; }
        public int Uploads { get; private set; }
        public string Body { get; private set; } = "";
        public HttpClient CreateClient(string name) => new(this, disposeHandler: false);
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Assert.Equal(accessToken, request.Headers.Authorization!.Parameter);
            if (request.RequestUri!.AbsolutePath == $"/v23.0/{phoneNumberId}/media")
            {
                Assert.IsType<MultipartFormDataContent>(request.Content);
                Uploads++;
                AfterUpload?.Invoke();
                return new(HttpStatusCode.OK) { Content = JsonContent.Create(new { id = "991" }) };
            }
            Assert.Equal($"/v23.0/{phoneNumberId}/messages", request.RequestUri.AbsolutePath);
            Body = await request.Content!.ReadAsStringAsync(cancellationToken);
            Submissions++;
            return new(SubmissionStatus) { Content = JsonContent.Create(new { messages = new[] { new { id = "wamid.reply" } } }) };
        }
    }
}


public sealed class StudioWhatsAppVoiceFactAttribute : FactAttribute
{
    public StudioWhatsAppVoiceFactAttribute()
    {
        if (string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("STUDIO_TEST_POSTGRES")) ||
            string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("STUDIO_TEST_WHATSAPP_CODECS")))
            Skip = "Set the disposable PostgreSQL connection and WhatsApp FFmpeg fixture directory.";
    }
}
