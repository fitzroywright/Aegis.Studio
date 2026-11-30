using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Aegis.Studio.Web.Email;
using Common.Messaging;
using Xunit;

namespace Aegis.Studio.Web.Tests;

public sealed class StudioGraphDraftSenderTests
{
    private static readonly MessageRecipient Recipient = new("client", "Client", "client@outside.test");

    [Fact]
    public void SelectsDraftsForLargeEncodedMessages()
    {
        Assert.False(StudioGraphDraftSender.RequiresDraft(Recipient, Request(1_000_000), Guid.NewGuid(), "hub@studio.test"));
        Assert.True(StudioGraphDraftSender.RequiresDraft(Recipient, Request(2_500_000), Guid.NewGuid(), "hub@studio.test"));
        Assert.True(StudioGraphDraftSender.RequiresDraft(Recipient, Request(15_000_000), Guid.NewGuid(), "hub@studio.test"));
    }

    [Theory]
    [InlineData("me")]
    [InlineData("users/hub%40studio.test")]
    public async Task CreatesDraftWithMessageHeadersThenUploadsAndSubmits(string mailbox)
    {
        using var handler = new GraphHandler();
        using var client = new HttpClient(handler);
        int renewals = 0;
        await new StudioGraphDraftSender(client).SendAsync(mailbox, "hub@studio.test", "access-token", Recipient,
            Request(4_000_000, 20), Guid.NewGuid(), () => renewals++, default);

        string messages = $"/v1.0/{mailbox}/messages";
        Assert.Equal(new[] { $"POST {messages}", $"POST {messages}/draft/attachments/createUploadSession",
            "PUT /upload", "PUT /upload", $"POST {messages}/draft/attachments", $"POST {messages}/draft/send" }, handler.Calls);
        Assert.Equal(handler.Calls.Count, renewals);
        Assert.Equal(new[] { "bytes 0-3276799/4000000", "bytes 3276800-3999999/4000000" }, handler.Ranges);
        Assert.Contains("From: studio@studio.test", handler.DraftMime);
        Assert.Contains("Reply-To: hub@studio.test", handler.DraftMime);
        Assert.Contains("In-Reply-To: <reply@outside.test>", handler.DraftMime);
        Assert.Contains("X-Studio-Message-Id: correlation", handler.DraftMime);
        Assert.DoesNotContain("Content-Disposition: attachment", handler.DraftMime);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task FailedAttachmentPreventsSendAndDiscardsDraft(bool unexpectedUploadUrl)
    {
        using var handler = new GraphHandler { UploadStatus = HttpStatusCode.BadRequest,
            UploadUrl = unexpectedUploadUrl ? "https://outside.test/upload" : "https://outlook.office.com/upload" };
        using var client = new HttpClient(handler);
        Task Attempt() => new StudioGraphDraftSender(client).SendAsync("me", "hub@studio.test", "access-token", Recipient,
            Request(4_000_000), Guid.NewGuid(), () => { }, default);
        if (unexpectedUploadUrl) await Assert.ThrowsAsync<InvalidOperationException>(Attempt);
        else await Assert.ThrowsAsync<HttpRequestException>(Attempt);
        Assert.DoesNotContain(handler.Calls, call => call.EndsWith("/send", StringComparison.Ordinal));
        Assert.Equal("DELETE /v1.0/me/messages/draft", handler.Calls[^1]);
        if (unexpectedUploadUrl) Assert.Empty(handler.Ranges);
    }

    [Fact]
    public async Task AmbiguousSubmissionIsHeldWithoutDeletingOrResendingDraft()
    {
        using var handler = new GraphHandler { SendStatus = HttpStatusCode.ServiceUnavailable };
        using var client = new HttpClient(handler);
        await Assert.ThrowsAsync<ExternalDeliveryOutcomeUnknownException>(() =>
            new StudioGraphDraftSender(client).SendAsync("me", "hub@studio.test", "access-token", Recipient,
                Request(4_000_000), Guid.NewGuid(), () => { }, default));
        Assert.Single(handler.Calls, call => call.EndsWith("/send", StringComparison.Ordinal));
        Assert.DoesNotContain(handler.Calls, call => call.StartsWith("DELETE", StringComparison.Ordinal));
    }

    private static MessageRequest Request(params int[] attachmentSizes) => new()
    {
        Title = "Photos", Body = "Your photographs are ready.", BodyIsHtml = false,
        Attachments = attachmentSizes.Select((size, i) => new MessageAttachment($"photo-{i}.jpg", "image/jpeg", new byte[size])).ToArray(),
        Metadata = new Dictionary<string, string>
        {
            ["Email.From"] = "studio@studio.test", ["Email.ReplyTo"] = "hub@studio.test",
            ["Email.MessageId"] = "<stable@studio.test>", ["Email.InReplyTo"] = "<reply@outside.test>", ["Studio.MessageId"] = "correlation"
        }
    };

    private sealed class GraphHandler : HttpMessageHandler
    {
        public List<string> Calls { get; } = [];
        public List<string> Ranges { get; } = [];
        public string DraftMime { get; private set; } = "";
        public string UploadUrl { get; init; } = "https://outlook.office.com/upload";
        public HttpStatusCode? UploadStatus { get; init; }
        public HttpStatusCode SendStatus { get; init; } = HttpStatusCode.Accepted;

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            string path = request.RequestUri!.AbsolutePath;
            Calls.Add($"{request.Method} {path}");
            if (request.Method == HttpMethod.Put)
            {
                Assert.Equal("outlook.office.com", request.RequestUri.Host);
                Assert.Null(request.Headers.Authorization);
                var range = request.Content!.Headers.ContentRange!;
                Ranges.Add(range.ToString());
                Assert.Equal(range.To - range.From + 1, request.Content.Headers.ContentLength);
                return new(UploadStatus ?? (range.To + 1 == range.Length ? HttpStatusCode.Created : HttpStatusCode.OK));
            }

            Assert.Equal("access-token", request.Headers.Authorization?.Parameter);
            if (path.EndsWith("/messages", StringComparison.Ordinal))
            {
                DraftMime = Encoding.UTF8.GetString(Convert.FromBase64String(await request.Content!.ReadAsStringAsync(token)));
                return new(HttpStatusCode.Created) { Content = JsonContent.Create(new { id = "draft" }) };
            }
            if (path.EndsWith("/createUploadSession", StringComparison.Ordinal))
                return new(HttpStatusCode.Created) { Content = JsonContent.Create(new { uploadUrl = UploadUrl }) };
            if (path.EndsWith("/attachments", StringComparison.Ordinal))
            {
                using var json = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(token));
                Assert.Equal(20, json.RootElement.GetProperty("contentBytes").GetBytesFromBase64().Length);
                return new(HttpStatusCode.Created);
            }
            if (path.EndsWith("/send", StringComparison.Ordinal)) return new(SendStatus);
            Assert.Equal(HttpMethod.Delete, request.Method);
            return new(HttpStatusCode.NoContent);
        }
    }
}
