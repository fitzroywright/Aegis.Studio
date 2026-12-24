using Aegis.Studio.Web.Messaging.WhatsApp;
using System.Security.Claims;
using System.Security.Cryptography;
using Aegis.Studio.Web.Finance;
using Aegis.Studio.Web.Galleries;
using Aegis.Studio.Web.Media;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Versioning;
using Common.Storage;
using Npgsql;

namespace Aegis.Studio.Web.Messaging;

public sealed record JobPhotoSendRequest(Guid RequestId, Guid[] VersionIds, string Subject, string Body, string Quality = "Full", string Method = "Email");

public sealed record JobPhotoSendResult(Guid MessageId, Guid ThreadId, string Status, string? ShareUrl=null, string? DeliveryMethod=null);

public static class JobPhotoDelivery
{
    public static string GalleryUrl(string? origin)
    {
        if(!Uri.TryCreate(origin,UriKind.Absolute,out var uri) || uri.Scheme!="https" || !string.IsNullOrEmpty(uri.UserInfo)
            || uri.AbsolutePath!="/" || !string.IsNullOrEmpty(uri.Query) || !string.IsNullOrEmpty(uri.Fragment))
            throw new ArgumentException("Configure PublicSite:WebBaseUrl as the HTTPS client website origin.");
        return uri.GetLeftPart(UriPartial.Authority)+"/#galleries";
    }

    internal const long MaximumSourceBytes = 100_000_000;
    internal static long EmailAttachmentLimit(IConfiguration configuration) =>
        Math.Clamp(configuration.GetValue("PhotoDelivery:MaxEmailAttachmentMegabytes", 15), 1, 100) * 1_000_000L;
    public static void ValidateQuality(string quality)
    {
        if(quality is not ("Full" or "Compressed" or "Proof")) throw new ArgumentException("Choose Full, Compressed or Proof.");
    }
    public static void ValidateSelection(Guid[]? ids, string method)
    {
        // Match the publication API's gallery size limit.
        int maximum = method is "Gallery" or "WhatsApp" ? 10_000 : 10;
        if(ids is null || ids.Length < 1 || ids.Length > maximum || ids.Any(id=>id==Guid.Empty) || ids.Distinct().Count()!=ids.Length)
            throw new ArgumentException($"Select between 1 and {maximum} distinct photographs.");
    }

    internal static async Task<JobPhotoSendResult> SendAsync(Guid jobId, JobPhotoSendRequest request, ClaimsPrincipal user,
        StudioDatabase db, JobAccessService access, StudioAddressBook book, StudioUnifiedMessaging router,
        StudioInAppMessageStore messages, IFileStorage storage, IWebHostEnvironment environment, IConfiguration configuration, CancellationToken token, StudioWhatsAppConversations? whatsapp = null)
    {
        if(!access.HasPermission(user,jobId,"ManageProduction") || !access.HasPermission(user,jobId,"ViewAttachments")
            || !access.HasPermission(user,jobId,"ReplyRequester")) throw new UnauthorizedAccessException();
        if(request.Method is not ("Email" or "Gallery" or "WhatsApp" or "Link"))throw new ArgumentException("Choose a delivery method.");
        ValidateSelection(request.VersionIds, request.Method);
        ValidateQuality(request.Quality);
        if(request.RequestId==Guid.Empty || string.IsNullOrWhiteSpace(request.Subject) || request.Subject.Length>200
            || request.Subject.Contains('\r') || request.Subject.Contains('\n') || string.IsNullOrWhiteSpace(request.Body) || request.Body.Length>10000)
            throw new ArgumentException("Supply a subject and message.");
        Guid clientId, workspaceId; string email; string? galleryUrl=null;
        using(var c=db.OpenConnection())
        {
            using(var q=new NpgsqlCommand("select c.id,coalesce(c.email,''), j.workspace_id from studio_jobs j join studio_clients c on c.id=j.client_id where j.id=$1",c))
            {
                q.Parameters.AddWithValue(jobId);
                using var r=q.ExecuteReader();
                if(!r.Read())throw new ArgumentException("Link the Job to a client before sending photographs.");
                clientId=r.GetGuid(0);email=r.GetString(1);workspaceId=r.GetGuid(2);
            }
            if(request.Method=="Link" || (request.Method=="Email" && request.Quality!="Proof"))FinanceReleaseStore.Require(c,null,jobId);
            using(var q=new NpgsqlCommand("""
                select count(distinct v.id) from studio_media_assets a join studio_asset_versions v
                  on v.id=a.approved_version_id and v.job_id=a.job_id and v.asset_key=a.asset_key
                where a.job_id=$1 and v.id=any($2) and a.deleted_at_utc is null
                and a.production_status not in ('Blocked','Needs Retake','Needs QC')
                and not exists(select 1 from studio_production_items i where i.asset_id=a.id and i.source_version_id=v.id and i.qc_state not in ('Passed','Cancelled'))
                """,c))
            {
                q.Parameters.AddWithValue(jobId);
                q.Parameters.AddWithValue(request.VersionIds);
                if(q.ExecuteScalar() is not long approvedCount || approvedCount!=request.VersionIds.Length)
                    throw new ArgumentException("Only approved, active photographs with completed quality checks may be sent.");
            }
            if(request.Method is "Gallery" or "WhatsApp")
            {
                using var q=new NpgsqlCommand("""
                    select exists(select 1 from studio_gallery_exports e
                    join studio_workflow_publications p on p.id=e.publication_id and p.job_id=e.job_id
                    join studio_workflow_submissions s on s.id=p.submission_id
                    join studio_jobs j on j.id=p.job_id
                    where e.job_id=$1 and e.client_id=$2 and j.client_id=$2
                      and e.state='Published' and s.kind='Finished' and s.status='Approved'
                      and j.status in ('Ready for Delivery','Delivered','Completed')
                      and (select array_agg(distinct (x->>'versionId')::uuid order by (x->>'versionId')::uuid) from jsonb_array_elements(s.manifest) x)=$3)
                    """,c);
                q.Parameters.AddWithValue(jobId);q.Parameters.AddWithValue(clientId);q.Parameters.AddWithValue(request.VersionIds.Order().ToArray());
                if(q.ExecuteScalar() is not true)throw new ArgumentException("Select exactly the photographs in an already published client gallery. Publish through Front Desk first.");
                galleryUrl=GalleryUrl(configuration["PublicSite:WebBaseUrl"]);
            }
        }
        if (request.Method == "WhatsApp")
        {
            var jobThread = messages.GetOrCreateScoped(user,"Job",jobId);
            router.AssertSendAccess(jobThread.Id,user);
            var service = whatsapp ?? throw new ArgumentException("Configure WhatsApp gallery delivery first.");
            string body = request.Body.Trim() + "\n\nOpen your private gallery and sign in with your verified client account: " + galleryUrl;
            Guid message = await service.QueueWorkflowAsync(new(request.RequestId, clientId, workspaceId, jobId,
                "Gallery", request.Subject, body), user, token);
            return new(message, jobThread.Id, "Queued", DeliveryMethod:"WhatsApp");
        }
        email = StudioAddressBook.ValidateAddress(email);
        var destination=book.Get(clientId,user);
        if(destination.ContactType!="Client" || destination.DeliveryMode!="ExternalOnly" || destination.Status!="Active"
            || StudioAddressBook.Normalize(destination.EmailAddress)!=email)
            throw new ArgumentException("The client email routing does not match the Job's client.");
        var thread=messages.GetOrCreateScoped(user,"Job",jobId);
        router.AssertSendAccess(thread.Id,user);
        var versions = new StudioVersionStore(db,storage);
        string actor = StudioUnifiedMessaging.CurrentUser(user);
        long attachmentLimit = EmailAttachmentLimit(configuration);
        if(request.Method=="Link") return await SendLinkAsync("Full");
        if(request.Method=="Email" && JobPhotoLinks.Exists(db, jobId, clientId, request.RequestId, actor))
            return await SendLinkAsync(request.Quality);

        async Task<JobPhotoSendResult> SendLinkAsync(string quality)
        {
            if (request.Method == "Email")
            {
                if (!JobPhotoLinks.Enabled(configuration))
                    throw new ArgumentException($"The selected photographs exceed the {attachmentLimit / 1_000_000} MB email budget or the per-file storage limit. Select fewer photographs or enable private download links.");
                // A fallback uses the same release policy as a manually created download link.
                using var c = db.OpenConnection();
                FinanceReleaseStore.Require(c, null, jobId);
            }
            foreach(var id in request.VersionIds)
            {
                var photo=versions.Get(jobId,id)??throw new KeyNotFoundException();
                if(!string.Equals(photo.ContentType,"image/jpeg",StringComparison.OrdinalIgnoreCase)||photo.SizeBytes<1||photo.SizeBytes>MaximumSourceBytes)
                    throw new ArgumentException("Links support approved JPEG photographs up to 100 MB each.");
            }
            string url=JobPhotoLinks.Create(db,configuration,jobId,clientId,request.RequestId,actor,request.VersionIds,quality);
            string body=request.Body.Trim()+"\n\nDownload your selected photographs using this private, expiring link. Do not forward it: "+url;
            var sent=await router.SendAsync(new UnifiedSendRequest(request.RequestId,thread.Id,request.Subject,body,[clientId]),new FormFileCollection(),user,token);
            return new(sent.MessageId,sent.ThreadId,sent.Status,DeliveryMethod:"Link");
        }
        if(galleryUrl is not null)
        {
            string body=request.Body.Trim()+"\n\nOpen your private gallery and sign in with your verified client account: "+galleryUrl;
            var sent=await router.SendAsync(new UnifiedSendRequest(request.RequestId,thread.Id,request.Subject,body,[clientId]),new FormFileCollection(),user,token);
            return new(sent.MessageId,sent.ThreadId,sent.Status);
        }
        var files=new FormFileCollection();
        var buffers=new List<MemoryStream>();
        long storageLimit = StudioMessageAttachmentStore.MaximumFileBytes(configuration);
        try
        {
            long total=0;
            foreach(var id in request.VersionIds.Order())
            {
                var version=versions.Get(jobId,id)??throw new KeyNotFoundException();
                if(!string.Equals(version.ContentType,"image/jpeg",StringComparison.OrdinalIgnoreCase))
                    throw new ArgumentException("Only approved JPEG photographs can be emailed.");
                if(version.SizeBytes<=0 || version.SizeBytes>MaximumSourceBytes)
                    throw new ArgumentException("Email delivery supports approved JPEG photographs up to 100 MB each.");
                long remaining = Math.Min(attachmentLimit-total,storageLimit);
                if(request.Quality=="Full" && version.SizeBytes>remaining) return await SendLinkAsync(request.Quality);
                await using var source=await new StoredVersionRecovery(storage,environment).OpenAsync(version,token);
                var buffer=new MemoryStream();buffers.Add(buffer);
                byte[] chunk=new byte[65536];int read;
                while((read=await source.ReadAsync(chunk.AsMemory(),token))!=0)
                {
                    if(read>version.SizeBytes-buffer.Length)throw new InvalidOperationException("Stored photograph integrity check failed.");
                    await buffer.WriteAsync(chunk.AsMemory(0,read),token);
                }
                if(buffer.Length!=version.SizeBytes || !Convert.ToHexString(SHA256.HashData(buffer.ToArray())).Equals(version.Sha256,StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("Stored photograph integrity check failed.");
                buffer.Position=0;
                if(request.Quality!="Full")
                {
                    byte[] encoded=RenderVariant(buffer,request.Quality);
                    buffer.Dispose();
                    buffer=new MemoryStream(encoded,writable:false);buffers.Add(buffer);
                }
                if(buffer.Length>remaining) return await SendLinkAsync(request.Quality);
                total+=buffer.Length;buffer.Position=0;
                files.Add(new FormFile(buffer,0,buffer.Length,"file",request.Quality.ToLowerInvariant()+"-"+id.ToString("N")+"-"+Path.GetFileName(version.FileName))
                    {Headers=new HeaderDictionary(),ContentType="image/jpeg"});
            }
            var sent=await router.SendJobPhotoAttachmentsAsync(new UnifiedSendRequest(request.RequestId,thread.Id,request.Subject,request.Body,[clientId]),files,user,token);
            return new(sent.MessageId,sent.ThreadId,sent.Status);
        }
        finally { foreach(var buffer in buffers)buffer.Dispose(); }
    }

    internal static byte[] RenderVariant(Stream jpeg, string quality)
    {
        if (quality == "Proof") return GalleryProofs.Render(jpeg);
        if (quality != "Compressed") throw new ArgumentException("Choose Compressed or Proof.");
        using var image = StudioImageProcessor.DecodeOriented(jpeg);
        using var resized = StudioImageProcessor.ResizeMax(image,2048);
        return StudioImageProcessor.EncodeJpeg(resized,82);
    }
}
