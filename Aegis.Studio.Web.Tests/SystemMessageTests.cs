using System.Text;
using System.Text.Json;
using Aegis.Studio.Application.EmailRouting;
using Aegis.Studio.Web.Email;
using Aegis.Studio.Web.FrontDesk;
using Aegis.Studio.Web.Messaging;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Storage;
using Xunit;
using static Aegis.Studio.Web.Email.SystemMessageSubtype;

namespace Aegis.Studio.Web.Tests;

[Collection("Studio email database")]
public sealed class SystemMessageTests
{
    [Theory]
    [InlineData("Your verification code is 123456", "support@account.test", Verification)]
    [InlineData("New sign-in on your account", "account@service.test", SecurityAlert)]
    [InlineData("Automatic reply: Appointment", "client@outside.test", AutomaticReply)]
    [InlineData("Your statement is ready", "notifications@service.test", Notification)]
    [InlineData("Delivery Status Notification (Failure)", "postmaster@service.test", DeliveryFailure)]
    [InlineData("Re: your verification code", "client@outside.test", null)]
    [InlineData("Can we book a wedding? Delivery failed last time", "client@outside.test", null)]
    public void ClassifiesByDeterministicSignals(string subject, string from, SystemMessageSubtype? expected)
    {
        var result = SystemMessageClassifier.Classify(Email(subject, from));
        Assert.Equal(expected,result?.Subtype);
    }

    [Fact]
    public void RecognizesStandardsBasedDeliveryReportsAndAutomaticReplyHeaders()
    {
        var email = Email("Mail report","reports@example.test","Final-Recipient: rfc822; customer@example.test\nDiagnostic-Code: smtp; 552 5.2.2 mailbox full") with
        {
            InternetHeaders = new Dictionary<string,string> { ["content-type"] = "multipart/report; report-type=delivery-status" }
        };
        var failure = SystemMessageClassifier.Classify(email)!;
        Assert.Equal("example.test",failure.Provider);
        Assert.Equal("552 5.2.2",failure.ErrorCode);
        Assert.Equal(["customer@example.test"],failure.AffectedRecipients);
        Assert.Contains("full",failure.ProbableCause);
        var automaticallySubmitted = Email("Back tomorrow") with
        {
            InternetHeaders = new Dictionary<string,string> { ["auto-submitted"] = "auto-replied; owner-email=client@outside.test" }
        };
        Assert.Equal(AutomaticReply,SystemMessageClassifier.Classify(automaticallySubmitted)?.Subtype);
    }

    [Theory]
    [InlineData("550 5.1.1 RESOLVER.ADR.ExRecipNotFound IMCEAEX-legacy@exchange.test","550 5.1.1","X500")]
    [InlineData("550 5.7.520 Access denied, external forwarding is blocked AS(7555)","550 5.7.520","forwarding rule")]
    [InlineData("Remote server returned '550' for the mailbox forwarding rule in Microsoft Exchange","550","forwarding rule")]
    public void ExplainsExchangeFailures(string diagnostic, string code, string correctiveAction)
    {
        var email = Email("Undeliverable: Portrait proofs","MicrosoftExchange988e@studio.test",
            "Final-Recipient: rfc822; customer@example.test\nDiagnostic-Code: smtp; "+diagnostic+
            "\nOriginal message headers:\nSubject: Portrait proofs\nTo: wrong@example.test");
        var message = SystemMessageClassifier.Classify(email)!;
        Assert.Equal(DeliveryFailure,message.Subtype);
        Assert.Equal("Microsoft Exchange",message.Provider);
        Assert.Equal(code,message.ErrorCode);
        Assert.Equal(["customer@example.test"],message.AffectedRecipients);
        Assert.Equal("Portrait proofs",message.OriginalSubject);
        Assert.Contains(correctiveAction,message.RecommendedAction);
    }

    [StudioPostgresFact]
    public async Task IntakeStoresExactOriginalAndNeverCreatesBusinessRecordsForSystemMail()
    {
        using var fixture = await UnifiedMessagingPersistenceTests.Fixture.Create();
        var db = new StudioDatabase(fixture.Source);
        var workspace = new WorkspaceStore(db).Create(new("Mail","mail@studio.test","mail",true,1));
        var access = new WorkspaceAccessService(db);
        var jobs = new JobAccessService(db);
        var system = new StudioSystemMessages(db,access,jobs,fixture.Associations,fixture.Messages);
        var inbox = new StudioUnifiedInbox(db,access,jobs);
        access.SaveMember(workspace.Id,new("paul","Paul",true,WorkspacePermissionSet.Manager));
        access.SaveMember(workspace.Id,new("tamara","Tamara",true,WorkspacePermissionSet.ViewOnly with { ViewAttachments=false }));
        var email = Email("Your verification code is 123456","account@service.test","  Use 123456.\n  ") with
        {
            InternetHeaders = new Dictionary<string,string> { ["X-Original-Header"] = "provider-value" },
            Attachments = [new("original-message.eml","message/rfc822",Encoding.UTF8.GetBytes("Subject: Verify\r\n\r\nUse 123456."),IsOriginalMessage:true),
                new("details.txt","text/plain",[1,2,3])],
            ProviderMessageId = "verification-provider-id"
        };

        var first = await fixture.Intake.ReceiveAsync(email,default);
        Assert.True(first.Routed);
        Assert.Equal(workspace.Id,first.WorkspaceId);
        Assert.True((await fixture.Intake.ReceiveAsync(email,default)).WasDuplicate);
        Assert.Equal(0,fixture.Count("studio_conversations"));
        Assert.Equal(0,fixture.Count("studio_jobs"));
        Assert.Equal(0,fixture.Count("studio_bookings"));
        Assert.Equal(0,fixture.Count("studio_clients"));
        var row = Assert.Single(inbox.Get(fixture.Paul,0,100,"System Message",null).Items);
        Assert.True(row.IsSystemMessage);
        Assert.Equal("Verification message",row.Message.Subject);
        Assert.Empty(row.Message.Body);
        Assert.Empty(inbox.Get(fixture.Paul,0,100,"123456",null).Items);
        Assert.Empty(inbox.Get(fixture.Other,0,100,null,null).Items);
        Assert.Empty(system.List(fixture.Other));
        var summary = Assert.Single(system.List(fixture.Paul));
        Assert.Equal(Verification,summary.Classification.Subtype);
        Assert.True(summary.CanManage);
        Assert.False(Assert.Single(system.List(fixture.Tamara)).CanManage);
        var legacyFiles = new AttachmentStore(fixture.HostingEnvironment,fixture.Configuration,db,fixture.Storage);
        Assert.Throws<UnauthorizedAccessException>(()=>system.ReadOriginal(summary.Id,fixture.Other,legacyFiles,fixture.Attachments));
        Assert.Throws<UnauthorizedAccessException>(()=>system.Edit(summary.Id,new(SecurityAlert,null,false),fixture.Tamara));
        Assert.Throws<UnauthorizedAccessException>(()=>system.AssertThreadAttachmentAccess(summary.Id,summary.ThreadId,fixture.Tamara));
        var original = JsonSerializer.SerializeToElement(system.ReadOriginal(summary.Id,fixture.Paul,legacyFiles,fixture.Attachments),new JsonSerializerOptions(JsonSerializerDefaults.Web));
        Assert.Equal(email.Subject,original.GetProperty("message").GetProperty("subject").GetString());
        Assert.Equal(email.Body,original.GetProperty("message").GetProperty("body").GetString());
        Assert.Equal("provider-value",original.GetProperty("headers").GetProperty("X-Original-Header").GetString());
        Assert.Equal(2,original.GetProperty("files").GetArrayLength());
        var attachments = fixture.Attachments.GetForThread(summary.ThreadId);
        Assert.Equal(2,attachments.Count);
        Assert.Empty(fixture.Attachments.GetForThread(summary.ThreadId,includeSystemFiles:false));
        var originalFile = Assert.Single(attachments,file=>file.FileName=="original-message.eml");
        Assert.Equal(email.FileAttachments.Single(file=>file.IsOriginalMessage).Content,
            File.ReadAllBytes(fixture.Attachments.GetPhysicalPath(originalFile)));
        Assert.True(Assert.Single(fixture.Messages.GetMessages(summary.ThreadId,fixture.Paul)).IsSystemMessage);
        using (var connection = fixture.Source.OpenConnection())
        using (var transaction = connection.BeginTransaction())
            Assert.Empty(StudioUnifiedMessaging.LastInboundMessageId(connection,transaction,summary.ThreadId));
        Assert.DoesNotContain(fixture.Book.GetAll(),entry=>entry.EmailAddress==email.FromAddress);

        var normal = await fixture.Intake.ReceiveAsync(Email("Request a portrait session") with { MessageId="<normal@outside.test>" },default);
        Assert.True(normal.CreatedConversation);
        Assert.Equal(1,fixture.Count("studio_conversations"));
        Assert.Equal(1,fixture.Count("studio_system_message_classifications"));
    }

    [StudioPostgresFact]
    public async Task HistoricalSystemMessagesAreClassifiedInPlaceAndStaffEditsSurviveBackfill()
    {
        using var fixture = await UnifiedMessagingPersistenceTests.Fixture.Create();
        var db = new StudioDatabase(fixture.Source);
        var workspace = new WorkspaceStore(db).Create(new("Mail","mail@studio.test","mail",true,1));
        var access = new WorkspaceAccessService(db);
        access.SaveMember(workspace.Id,new("paul","Paul",true,WorkspacePermissionSet.Manager));
        access.SaveMember(workspace.Id,new("tamara","Tamara",true,WorkspacePermissionSet.ViewOnly));
        var system = new StudioSystemMessages(db,access,new JobAccessService(db),fixture.Associations,fixture.Messages);
        var route = new EmailRouteResult(true,workspace.Id,workspace.Name,workspace.EmailAddress,null);
        var date = DateTimeOffset.UtcNow.AddDays(-2);
        var historical = fixture.Studio.ReceiveEmail(Email("Undeliverable: Proofs","postmaster@outside.test","SMTP error: 550") with { ReceivedAt=date },route).Conversation;
        var ordinary = fixture.Studio.ReceiveEmail(Email("Wedding enquiry") with { MessageId="<other@outside.test>" },route).Conversation;
        Assert.Empty(system.List(fixture.Paul));
        Assert.Equal(1,system.Backfill(default));
        var row = Assert.Single(system.List(fixture.Paul));
        Assert.Equal(historical.Id,row.ThreadId);
        Assert.Equal("Conversation",row.Kind);
        Assert.Equal(DeliveryFailure,row.Classification.Subtype);
        Assert.Equal(date.ToUnixTimeSeconds(),row.ReceivedAtUtc.ToUnixTimeSeconds());
        Assert.Equal(2,fixture.Count("studio_conversations"));
        Assert.Equal(ordinary.Subject,fixture.Studio.GetConversation(ordinary.Id)?.Subject);
        Assert.Throws<InvalidOperationException>(()=>system.Edit(row.Id,new(DeliveryFailure,"other",false),fixture.Paul));
        system.Edit(row.Id,new(DeliveryFailure,"tamara",true),fixture.Paul);
        var resolved = Assert.Single(system.List(fixture.Paul));
        Assert.Equal("tamara",resolved.AssignedTo);
        Assert.NotNull(resolved.ResolvedAtUtc);
        Assert.Equal(0,system.Backfill(default));
        system.Edit(row.Id,new(null,null,false),fixture.Paul);
        Assert.Equal(0,system.Backfill(default));
        Assert.Empty(system.List(fixture.Paul));
        Assert.Equal(2,fixture.Count("studio_conversations"));
    }

    private static InboundEmail Email(string subject, string from = "client@outside.test", string body = "Message body") =>
        new("<test@outside.test>",null,from,from,["mail@studio.test"],[],new Dictionary<string,string>(),subject,body,DateTimeOffset.UtcNow);
}
