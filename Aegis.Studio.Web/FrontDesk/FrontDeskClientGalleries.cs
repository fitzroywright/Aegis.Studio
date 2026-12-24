using Aegis.Studio.Web.Messaging.WhatsApp;
using System.Security.Claims;
using System.Text.Json;
using Aegis.Studio.Web.Crm;
using Aegis.Studio.Web.Intake;
using Aegis.Studio.Web.Messaging;
using Aegis.Studio.Web.Configuration;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Workflow;

namespace Aegis.Studio.Web.FrontDesk;

internal static class FrontDeskClientGalleries
{
    internal sealed record Gallery(Guid Id, Guid JobId, string JobTitle, int PhotoCount, string Status, DateTimeOffset? PublishedAtUtc, bool HasPublication,
        DateOnly? SessionDate, Guid[] PhotoVersions, bool CanPrepare);
    internal sealed record WebsiteGallery(Guid Id, string State, string Title, int PhotoCount, DateTimeOffset? PublishedAtUtc, bool? PreviewsReady = null, DateTimeOffset? ExpiresAt = null, Guid? CoverVersionId = null, DateOnly? SessionDate = null);
    internal sealed record GalleryAction(string Action, Guid RequestId, string? Reason = null);

    internal static void MapFrontDeskClientGalleries(this WebApplication app)
    {
        var group = app.MapGroup("/api/frontdesk/clients/{clientId:guid}/galleries").RequireAuthorization();
        group.AddEndpointFilter(async (context, next) =>
        {
            context.HttpContext.Response.Headers.CacheControl = "no-store";
            try { return await next(context); }
            catch (UnauthorizedAccessException) { return Results.Forbid(); }
            catch (KeyNotFoundException) { return Results.NotFound(); }
            catch (WorkflowConflictException) { return StudioError.Conflict("The job changed. Refresh the gallery and review its current status.", "gallery_job_changed"); }
            catch (ArgumentException ex) { return StudioError.Validation(ex.Message); }
            catch (Exception ex) when (!context.HttpContext.RequestAborted.IsCancellationRequested &&
                (GalleryProblems.IsReferenceFailure(ex) || ex is InvalidOperationException &&
                    ExternalIntegrationIsolation.Enabled(context.HttpContext.RequestServices.GetRequiredService<IConfiguration>())))
            {
                var config = context.HttpContext.RequestServices.GetRequiredService<IConfiguration>();
                var action = context.Arguments.OfType<GalleryAction>().FirstOrDefault()?.Action;
                string failure = action switch
                {
                    "preview" => "Studio could not open the gallery preview.",
                    "open" => "Studio could not open the live gallery.",
                    "publish" => "Studio could not publish the gallery.",
                    "withdraw" => "Studio could not withdraw the gallery.",
                    "email" or "instructions" => "Studio could not confirm the gallery before queuing email.",
                    _ => "Studio could not check the gallery."
                };
                return GalleryProblems.ForReferenceFailure(ex,config,failure);
            }
        });
        group.MapGet("", async (Guid clientId, ClaimsPrincipal user, StudioDatabase db, JobAccessService access,
            IConfiguration config, WorkflowStore workflow, StudioWhatsAppSettings whatsapp, Guid? jobId, CancellationToken ct) =>
        {
            var galleries = Read(db, user, access, clientId, jobId:jobId);
            bool manage = CanUse(user, db);
            bool transfer = TransferEnabled(config);
            var crm = new CrmAccess(db, user);
            var confirmed = new Dictionary<Guid, WebsiteGallery>();
            StudioError? statusIssue = null;
            try
            {
                foreach (var ids in galleries.Where(CanCheckWebsite).Select(g => g.Id).Chunk(500))
                {
                    using var site = new PublicSiteClient(config);
                    foreach (var row in await WebsiteStatus(site, clientId, ids, ct)) confirmed[row.Id] = row;
                }
            }
            catch (Exception ex) when (!ct.IsCancellationRequested && (GalleryProblems.IsReferenceFailure(ex) ||
                ex is InvalidOperationException && ExternalIntegrationIsolation.Enabled(config)))
            {
                statusIssue = GalleryProblems.ForReferenceFailure(ex,config,"Studio could not check the gallery status.");
            }

            bool statusAvailable = statusIssue is null;
            var items = galleries.Select(g =>
            {
                var website = confirmed.GetValueOrDefault(g.Id);
                var status = ConfirmStatus(g, website, statusAvailable);
                Guid cover = website?.CoverVersionId is Guid chosen && g.PhotoVersions.Contains(chosen)
                    ? chosen : g.PhotoVersions.FirstOrDefault();
                bool live = status == "Published / Live" && website?.State == "Published";
                bool ready = g.Status == "Ready to Publish" && website?.State == "Staged";
                bool canPrepare = g.CanPrepare && transfer && CanPrepare(workflow, access, user, g.JobId);
                bool canSend = manage && live && crm.Has(CrmPermissions.Send) && access.HasPermission(user,g.JobId,"ReplyRequester");
                string? blockedReason = status switch
                {
                    "Awaiting Approval" => "Approve the finished submission from the associated job before preparing this gallery.",
                    "Preparing" => "The photographs are being transferred. Gallery actions will become available when preparation finishes.",
                    "Ready to Prepare" when !g.CanPrepare => "Move the associated job to Ready for Delivery before preparing its approved gallery.",
                    "Ready to Prepare" when !transfer => "Ask a Studio administrator to enable Manifest gallery transfer.",
                    "Ready to Prepare" when !canPrepare => "Ask an authorized job team member to prepare this gallery.",

                    "Ready to Publish" when website?.PreviewsReady == false => "Protected previews are missing. Ask a Studio administrator to check preview processing.",
                    "Ready to Publish" when !manage => "Front Desk or a Studio administrator can preview and publish this gallery.",
                    "Publication Failed" => "Studio could not confirm this gallery. Check the reference site connection and preparation status.",
                    "Revoked" => "Customer access has been withdrawn.",
                    "Expired" => "Customer access has expired. Review the associated job before sharing photographs again.",
                    _ => null
                };
                return new { g.Id, g.JobId, g.JobTitle, title = website?.Title ?? g.JobTitle,
                    sessionDate = website?.SessionDate ?? g.SessionDate, expiresAt = website?.ExpiresAt,
                    thumbnailUrl = cover == Guid.Empty ? null : $"/api/jobs/{g.JobId:D}/versions/by-id/{cover:D}/preview?size=thumbnail",
                    photoCount = website?.PhotoCount ?? g.PhotoCount, publishedAtUtc = website?.PublishedAtUtc ?? g.PublishedAtUtc,
                    status, blockedReason, canPrepare, canPreview = manage && ready && website?.PreviewsReady != false,
                    previewsReady = website?.PreviewsReady,
                    canPublish = manage && (g.Status is "Ready to Publish" or "Publication Failed") &&
                        (website?.State is "Staged" or "Published") && website?.PreviewsReady != false,
                    isLive = live, canOpen = manage && live && website?.PreviewsReady != false,
                    canCopy = manage && live, canSend,
                    canManage = manage && (ready || live),
                    canWithdraw = manage && (ready || live) && workflow.CanManage(user,g.JobId),
                    canWhatsApp = canSend && whatsapp.RealEnabled };
            });
            return Results.Ok(new { items, statusAvailable,
                statusMessage = statusIssue is null ? null : statusIssue.Error + " " + statusIssue.NextStep });
        });
        group.MapPost("/{galleryId:guid}/presentation", async (Guid clientId, Guid galleryId, JsonElement request,
            ClaimsPrincipal user, StudioDatabase db, JobAccessService access, IConfiguration config, CancellationToken ct) =>
        {
            var gallery = Read(db, user, access, clientId, galleryId).SingleOrDefault();
            if (gallery is null) return Results.NotFound();
            if (!CanUse(user, db)) return Results.Forbid();
            if (gallery.Status is not ("Ready to Publish" or "Published / Live") || !GalleryPushWorker.CanPublish(db, galleryId))
                return StudioError.Conflict("Prepare the current approved photographs before editing gallery settings.", "gallery_not_ready");
            if (request.ValueKind != JsonValueKind.Object)
                return StudioError.Validation("Provide the gallery settings as an object.");
            using var site = new PublicSiteClient(config);
            var settings = request.TryGetProperty("settings", out var value) ? value : (JsonElement?)null;
            var response = await site.PostJson($"/api/v1/galleries/{galleryId:D}/presentation", new { clientId, settings }, ct);
            if (settings is { ValueKind: JsonValueKind.Object })
                Audit(db, gallery.JobId, galleryId, new GalleryAction("presentation", Guid.NewGuid()), user);
            return Results.Ok(response);
        });
        group.MapPost("/{galleryId:guid}/actions", async (Guid clientId, Guid galleryId, GalleryAction request,
            ClaimsPrincipal user, StudioDatabase db, JobAccessService access, IConfiguration config, StudioUnifiedMessaging router,
            StudioInAppMessageStore messages, StudioAddressBook book, WorkflowStore workflow, StudioWhatsAppConversations whatsapp, CancellationToken ct) =>
        {
            if (request.RequestId == Guid.Empty || request.Action is not ("open" or "preview" or "copy" or "email" or "whatsapp" or "instructions" or "publish" or "prepare" or "withdraw"))
                return Results.BadRequest(new { error = "Choose a gallery action." });
            var gallery = Read(db, user, access, clientId, galleryId).SingleOrDefault();
            if (gallery is null) return new StudioError(404, "gallery_not_found", "warning", "Studio could not find this gallery for the selected client.",
                "Reopen the client’s gallery list. If the gallery is missing, check its job and client assignment.");
            if (request.Action == "prepare")
            {
                if (!CanPrepare(workflow, access, user, gallery.JobId)) return Results.Forbid();
                if (!TransferEnabled(config))
                    return new StudioError(409,"gallery_transfer_disabled","warning","Gallery transfer is disabled.",
                        "Ask a Studio administrator to enable Manifest gallery transfer.",AdministratorRequired:true);
                if (!gallery.CanPrepare)
                    return StudioError.Conflict("Approve the latest finished submission before preparing a gallery.", "gallery_not_ready");
                using var connection = db.OpenConnection();
                var revision = WorkflowStore.Snapshot(connection,null,gallery.JobId).GetProperty("revision").GetInt64();
                workflow.Execute(gallery.JobId,new("publish",revision,request.RequestId,
                    ExpectedGalleryClientId:clientId,ExpectedGallerySubmissionId:gallery.Id),user);
                return Results.Ok(new { status = "Preparing" });
            }
            if (!CanUse(user, db)) return Results.Forbid();
            if (request.Action is "email" or "instructions" or "whatsapp" &&
                (!new CrmAccess(db,user).Has(CrmPermissions.Send) || !access.HasPermission(user,gallery.JobId,"ReplyRequester")))
                return Results.Forbid();
            if (request.Action == "withdraw")
            {
                if (!workflow.CanManage(user,gallery.JobId)) return Results.Forbid();
                if (request.Reason?.Trim() is not { Length:>0 and <=1000 } reason)
                    return StudioError.Validation("Enter a reason of 1 to 1,000 characters for withdrawing this gallery.");
                using var reference = new PublicSiteClient(config);
                if (!await GalleryPushWorker.Withdraw(db,reference,galleryId,clientId,request.RequestId,WorkflowStore.Name(user),reason,ct))
                    return StudioError.Conflict("Only a prepared or published gallery can be withdrawn.", "gallery_withdrawal_unavailable");
                return Results.Ok(new { status = "Revoked" });
            }
            if (!CanCheckWebsite(gallery) || !GalleryPushWorker.CanPublish(db, galleryId))
                return StudioError.Conflict("The gallery is not ready for this action. Check that the current finished submission is approved, prepared and linked to this client.",
                    "gallery_not_ready");
            var origin = WebsiteOrigin(config);
            using var site = new PublicSiteClient(config);
            var website = (await WebsiteStatus(site, clientId, [galleryId], ct)).SingleOrDefault();
            if (request.Action == "publish")
            {
                if (!await GalleryPushWorker.PublishReviewed(db, site, gallery.Id, WorkflowStore.Name(user), ct))
                    return StudioError.Conflict("The current approved gallery must be staged before publication.", "gallery_not_staged");
                return Results.Ok(new { status = "Published" });
            }
            bool staged = request.Action == "preview";
            var status = ConfirmStatus(gallery, website, true);
            if (staged ? status != "Ready to Publish" || website?.State != "Staged" : status != "Published / Live")
                return status switch
                {
                    "Revoked" or "Expired" => StudioError.Conflict(
                        "The gallery’s access has ended. Ask a Studio administrator to review the publication before sharing it.", "gallery_access_ended"),
                    _ => StudioError.Conflict(
                        "The reference site does not have this gallery in the required state. Refresh the gallery status in Studio. If it is still missing, ask a Studio administrator to check the transfer.", "gallery_state_changed")
                };

            if (request.Action is "open" or "preview")
            {
                string staffUrl = await StaffUrl(site, origin, clientId, galleryId, staged, ct);
                Audit(db, gallery.JobId, gallery.Id, request, user);
                return Results.Ok(new { url = staffUrl });
            }

            string url = new Uri(origin, $"/?gallery={galleryId:D}#galleries").AbsoluteUri;
            if (request.Action == "copy")
            {
                Audit(db, gallery.JobId, gallery.Id, request, user);
                return Results.Ok(new { url });
            }

            string subject = request.Action == "instructions" ? "Your gallery access instructions" : $"Your {InstallationBranding.CustomerName(config)} gallery";
            string body = $"Open {website!.Title} and sign in with your verified client account.\n\n{url}";
            if (request.Action == "instructions")
                body += "\n\nIf your account is not yet linked to your Studio Client ID, contact Front Desk to verify your identity and request a one-time linking code.";
            if (request.Action == "whatsapp")
            {
                return await StudioWhatsAppConversations.ExecuteWorkflow(async () =>
                {
                    using var connection = db.OpenConnection();
                    Guid workspace = (Guid)(WorkflowStore.Scalar(connection, null,
                        "select workspace_id from studio_jobs where id=$1", gallery.JobId) ?? throw new KeyNotFoundException());
                    Guid messageId = await whatsapp.QueueWorkflowAsync(new(request.RequestId, clientId, workspace, gallery.JobId,
                        "Gallery", subject, body), user, ct);
                    return Results.Ok(new { messageId, status = "Queued" });
                });
            }

            using var c = db.OpenConnection();
            var email = StudioAddressBook.ValidateAddress(WorkflowStore.Scalar(c, null,
                "select coalesce(email,'') from studio_clients where id=$1", clientId) as string ?? "");
            var destination = book.Get(clientId, user);
            if (destination.ContactType != "Client" || destination.DeliveryMode != "ExternalOnly" || destination.Status != "Active"
                || StudioAddressBook.Normalize(destination.EmailAddress) != email)
                return new StudioError(409, "gallery_customer_email_unavailable", "warning",
                    "Studio could not queue the gallery notification because the client email route is unavailable.",
                    "Check the email address in Client Details. Ask a Studio administrator to check the routing if the address is correct.");
            var thread = messages.GetOrCreateScoped(user, "Job", gallery.JobId);
            var sent = await router.SendAsync(new UnifiedSendRequest(request.RequestId, thread.Id, subject, body, [clientId]),
                new FormFileCollection(), user, ct);
            if (sent.Status != "Queued")
                return new StudioError(409, "gallery_notification_needs_attention", "warning",
                    "Studio saved the gallery notification, but email delivery needs attention.",
                    "Open Job Messages to review the routing details. Ask a Studio administrator to verify the sending mailbox and email transport.",
                    AdministratorRequired: true);
            Audit(db, gallery.JobId, gallery.Id, request, user);
            return Results.Ok(new { sent.Status });
        });
    }

    internal static bool CanUse(ClaimsPrincipal user, StudioDatabase db) => user.IsInRole("Administrator") ||
        (new GlobalOperationalRoleStore(db).HasRole(user,StudioRoleNames.FrontDesk) &&
         FrontDeskBookingRequestEndpoints.Allowed(user,db));

    internal static List<Gallery> Read(StudioDatabase db, ClaimsPrincipal user, JobAccessService access, Guid clientId, Guid? galleryId = null, Guid? jobId = null)
    {
        var scope = new CrmAccess(db, user);
        scope.Client(clientId);
        var jobs = access.GetPermissionMap(user).Where(x => x.Value.AccessJob && x.Value.ViewJob && x.Value.ViewAttachments
            && (!jobId.HasValue || x.Key==jobId.Value))
            .Select(x => x.Key).ToArray();
        using var c = db.OpenConnection();
        using var q = WorkflowStore.Command(c, null, """
            select coalesce(p.id,s.id),j.id,j.title,jsonb_array_length(s.manifest),
              case when e.state='Revoked' or (e.state in ('Published','PendingReview') and
                (e.client_id is distinct from j.client_id or s.status<>'Approved' or j.status not in ('Ready for Delivery','Delivered','Completed'))) then 'Revoked'
              when s.status<>'Approved' then 'Awaiting Approval'
              when e.state='Published' then 'Published / Live'
              when e.state='Failed' then 'Publication Failed'
              when e.state='PendingReview' then 'Ready to Publish'
              when p.id is null then 'Ready to Prepare'
              else 'Preparing' end,
              coalesce(e.published_at_utc,case when e.state='Published' then e.updated_at_utc end),p.id is not null,
              coalesce(j.event_date,(select (entry.starts_at_utc at time zone 'America/Jamaica')::date
                from studio_schedule_entries entry where entry.job_id=j.id and entry.status<>'Cancelled'
                order by entry.starts_at_utc limit 1)),
              array(select v.id from jsonb_array_elements(s.manifest) with ordinality as item(value,ordinal)
                join studio_asset_versions v on v.id::text=item.value->>'versionId' and v.job_id=j.id
                where v.content_type like 'image/%' order by v.id),
              p.id is null and s.status='Approved' and j.status='Ready for Delivery'
            from studio_jobs j
            join studio_workflow_submissions s on s.job_id=j.id and s.kind='Finished'
            left join studio_workflow_publications p on p.submission_id=s.id and p.job_id=j.id
            left join studio_gallery_exports e on e.publication_id=p.id
            where j.client_id=$1 and j.id=any($2) and j.workspace_id=any($3)
              and ($4::uuid is null or coalesce(p.id,s.id)=$4) and ($5::uuid is null or j.id=$5)
              and (e.client_id is null or e.client_id=$1)
              and (p.id is not null or (s.status in ('Pending','Approved') and j.status not in ('Cancelled','Archived')
                and not exists(select 1 from studio_workflow_submissions newer
                  where newer.job_id=j.id and newer.kind='Finished' and newer.revision>s.revision)))
            order by (e.state is not distinct from 'Published') desc,coalesce(e.updated_at_utc,p.created_at_utc,s.submitted_at_utc) desc,s.id
            """, clientId, jobs, scope.Workspaces, (object?)galleryId ?? DBNull.Value, (object?)jobId ?? DBNull.Value);
        using var reader = q.ExecuteReader();
        var rows = new List<Gallery>();
        while (reader.Read())
            rows.Add(new(reader.GetGuid(0),reader.GetGuid(1),reader.GetString(2),reader.GetInt32(3),
                reader.GetString(4),reader.IsDBNull(5) ? null : reader.GetFieldValue<DateTimeOffset>(5),reader.GetBoolean(6),
                reader.IsDBNull(7) ? null : reader.GetFieldValue<DateOnly>(7),reader.GetFieldValue<Guid[]>(8),
                reader.GetBoolean(9)));
        return rows;
    }

    private static bool TransferEnabled(IConfiguration config) =>
        config["ClientGallery:Provider"] == "Manifest" && config.GetValue<bool>("PublicSite:GalleryPushEnabled")
            && !ExternalIntegrationIsolation.Enabled(config);

    private static bool CanPrepare(WorkflowStore workflow, JobAccessService access, ClaimsPrincipal user, Guid job) =>
        access.HasPermission(user,job,"EditJob") &&
        (workflow.IsFrontDesk(user) || workflow.CanManage(user,job) || workflow.IsProductionManager(user));

    private static bool CanCheckWebsite(Gallery gallery) => gallery.HasPublication &&
        gallery.Status is "Published / Live" or "Ready to Publish" or "Publication Failed" or "Revoked";

    internal static string ConfirmStatus(Gallery gallery, WebsiteGallery? website, bool statusAvailable)
    {
        if (website?.State == "Revoked" || gallery.Status == "Revoked") return "Revoked";
        if (website?.State == "Expired") return "Expired";
        if (statusAvailable && (gallery.Status == "Published / Live" && website?.State != "Published" ||
            gallery.Status == "Ready to Publish" && website is null)) return "Publication Failed";
        return gallery.Status;
    }

    internal static async Task<WebsiteGallery[]> WebsiteStatus(PublicSiteClient site, Guid clientId, Guid[] ids, CancellationToken ct) =>
        (await site.PostJson("/api/v1/galleries/status", new { clientId, ids }, ct))
            .Deserialize<WebsiteGallery[]>(JsonSerializerOptions.Web) ?? throw new JsonException();

    internal static Uri WebsiteOrigin(IConfiguration config)
    {
        try { return new Uri(JobPhotoDelivery.GalleryUrl(config["PublicSite:WebBaseUrl"] ?? "")); }
        catch (ArgumentException) { throw new PublicSiteConfigurationException("Configure the reference website as an HTTPS origin."); }
    }

    internal static async Task<string> StaffUrl(PublicSiteClient site, Uri origin, Guid client, Guid gallery, bool staged, CancellationToken ct)
    {
        var grant = await site.PostJson($"/api/v1/galleries/{gallery:D}/staff-grant", new { clientId = client, staged }, ct);
        if (grant.ValueKind != JsonValueKind.Object || !grant.TryGetProperty("token",out var value)
            || value.ValueKind != JsonValueKind.String || value.GetString() is not { Length: 64 } token
            || !token.All(Uri.IsHexDigit))
            throw new JsonException("The reference site returned an invalid staff preview grant.");
        return new Uri(origin,$"/staff-gallery/{gallery:D}/#grant={token}").AbsoluteUri;
    }

    private static void Audit(StudioDatabase db, Guid job, Guid gallery, GalleryAction request, ClaimsPrincipal user)
    {
        using var c = db.OpenConnection();
        WorkflowStore.Sql(c, null, """
            insert into studio_operational_audit(id,job_id,action,user_name,detail,created_at_utc)
            values($1,$2,$3,$4,$5,now()) on conflict(id) do nothing
            """, request.RequestId,job,"ClientGallery:"+request.Action,CrmAccess.Name(user),gallery.ToString("D"));
    }
}
