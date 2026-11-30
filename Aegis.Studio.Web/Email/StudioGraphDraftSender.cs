using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Common.Messaging;
using Common.Messaging.Channels.MicrosoftGraph;

namespace Aegis.Studio.Web.Email;

internal sealed class StudioGraphDraftSender(HttpClient http)
{
    internal const int InlineAttachmentLimit = 2_500_000;
    internal const int InlineMimeLimit = 4_000_000;
    private const int UploadSessionThreshold = 3_000_000;
    private const int UploadChunkBytes = 10 * 320 * 1024;

    internal static bool RequiresDraft(MessageRecipient recipient, MessageRequest request, Guid deliveryId, string sender)
    {
        long bytes = request.Attachments.Sum(attachment => (long)attachment.Content.Length);
        return bytes > InlineAttachmentLimit || (bytes > 0 &&
            MicrosoftGraphMimeEnvelope.Build(recipient, request, deliveryId, sender).Length > InlineMimeLimit);
    }

    internal async Task SendAsync(string mailboxPath, string sender, string bearer, MessageRecipient recipient,
        MessageRequest request, Guid deliveryId, Action renewLease, CancellationToken token)
    {
        string messages = $"https://graph.microsoft.com/v1.0/{mailboxPath}/messages";
        var draft = new MessageRequest { Title = request.Title, Body = request.Body, BodyIsHtml = request.BodyIsHtml, Metadata = request.Metadata };
        string mime = MicrosoftGraphMimeEnvelope.Build(recipient, draft, deliveryId, sender);
        using var created = await GraphAsync(HttpMethod.Post, messages, new StringContent(mime, Encoding.ASCII, "text/plain"));
        RequireStatus(created, HttpStatusCode.Created, "draft creation");
        using var draftJson = await ReadJsonAsync(created, token);
        string? id = draftJson.RootElement.GetProperty("id").GetString();
        if (string.IsNullOrWhiteSpace(id)) throw new InvalidOperationException("Graph did not provide a draft ID.");
        string draftUrl = messages + "/" + Uri.EscapeDataString(id);

        bool keepDraft = false;
        try
        {
            foreach (var attachment in request.Attachments)
            {
                if (attachment.Content.Length < UploadSessionThreshold)
                {
                    using var added = await GraphAsync(HttpMethod.Post, draftUrl + "/attachments",
                        JsonContent.Create(new Dictionary<string, object>
                        {
                            ["@odata.type"] = "#microsoft.graph.fileAttachment", ["name"] = attachment.FileName,
                            ["contentType"] = attachment.ContentType, ["contentBytes"] = attachment.Content
                        }));
                    RequireStatus(added, HttpStatusCode.Created, "draft attachment");
                    continue;
                }

                using var session = await GraphAsync(HttpMethod.Post, draftUrl + "/attachments/createUploadSession",
                    JsonContent.Create(new Dictionary<string, object>
                    {
                        ["AttachmentItem"] = new { attachmentType = "file", name = attachment.FileName,
                            size = attachment.Content.Length, contentType = attachment.ContentType }
                    }));
                RequireStatus(session, HttpStatusCode.Created, "upload session creation");
                using var uploadJson = await ReadJsonAsync(session, token);
                string? url = uploadJson.RootElement.GetProperty("uploadUrl").GetString();
                if (!Uri.TryCreate(url, UriKind.Absolute, out var uploadUri) || uploadUri.Scheme != "https" || !uploadUri.IsDefaultPort ||
                    uploadUri.UserInfo.Length != 0 || uploadUri.Fragment.Length != 0 ||
                    uploadUri.Host is not ("outlook.office.com" or "outlook.office365.com"))
                    throw new InvalidOperationException("Graph returned an unexpected attachment upload URL.");

                for (int offset = 0; offset < attachment.Content.Length; offset += UploadChunkBytes)
                {
                    int length = Math.Min(UploadChunkBytes, attachment.Content.Length - offset);
                    using var chunk = new HttpRequestMessage(HttpMethod.Put, uploadUri)
                    { Content = new ByteArrayContent(attachment.Content, offset, length) };
                    chunk.Content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
                    chunk.Content.Headers.ContentRange = new ContentRangeHeaderValue(offset, offset + length - 1, attachment.Content.Length);
                    renewLease();
                    using var uploaded = await http.SendAsync(chunk, token);
                    RequireStatus(uploaded, offset + length == attachment.Content.Length ? HttpStatusCode.Created : HttpStatusCode.OK, "attachment upload");
                }
            }

            using var send = Authorized(HttpMethod.Post, draftUrl + "/send", bearer);
            renewLease();
            keepDraft = true; // A lost send response must be reconciled before retrying.
            HttpResponseMessage sent;
            try { sent = await http.SendAsync(send, token); }
            catch (Exception ex) when (ex is HttpRequestException or OperationCanceledException)
            { throw new ExternalDeliveryOutcomeUnknownException(ex); }
            using (sent)
            {
                if (sent.StatusCode == HttpStatusCode.Accepted) return;
                if ((int)sent.StatusCode >= 500 || sent.StatusCode == HttpStatusCode.RequestTimeout || sent.IsSuccessStatusCode)
                    throw new ExternalDeliveryOutcomeUnknownException(new HttpRequestException("Graph draft submission requires reconciliation.", null, sent.StatusCode));
                keepDraft = false;
                RequireStatus(sent, HttpStatusCode.Accepted, "draft submission");
            }
        }
        finally
        {
            if (!keepDraft)
            {
                using var cleanup = Authorized(HttpMethod.Delete, draftUrl, bearer);
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                try { using var deleted = await http.SendAsync(cleanup, timeout.Token); }
                catch (Exception ex) when (ex is HttpRequestException or OperationCanceledException) { }
            }
        }

        async Task<HttpResponseMessage> GraphAsync(HttpMethod method, string url, HttpContent content)
        {
            using var message = Authorized(method, url, bearer);
            message.Content = content;
            renewLease();
            return await http.SendAsync(message, token);
        }
    }

    private static HttpRequestMessage Authorized(HttpMethod method, string url, string bearer)
    {
        var request = new HttpRequestMessage(method, url);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", bearer);
        return request;
    }

    private static void RequireStatus(HttpResponseMessage response, HttpStatusCode expected, string stage)
    {
        if (response.StatusCode != expected)
            throw new HttpRequestException($"Graph {stage} returned HTTP {(int)response.StatusCode}.", null, response.StatusCode);
    }

    private static async Task<JsonDocument> ReadJsonAsync(HttpResponseMessage response, CancellationToken token) =>
        await JsonDocument.ParseAsync(await response.Content.ReadAsStreamAsync(token), cancellationToken: token);
}
