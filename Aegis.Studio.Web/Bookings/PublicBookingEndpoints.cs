using System.Text.Json;
using Aegis.Studio.Web.FrontDesk;
using Aegis.Studio.Web.Pos;
using Aegis.Studio.Web.PublicApi;
using Common.Secrets;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Notifications;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Workflow;

namespace Aegis.Studio.Web.Bookings;

public static class PublicBookingEndpoints
{
    public static Task<IResult> RecordDeposit(Guid id, HttpContext context, IConfiguration configuration,
        ISecretProvider secrets, StudioDatabase database) =>
        ConfirmPayment<VerifiedDepositRequest>(context, configuration, secrets, database, request => request.Provider, request =>
        {
            var confirmed = new FrontDeskBookingRequestStore(database).RecordDeposit(id, request, "Website payment confirmation", external: true);
            return Results.Ok(new { confirmed.Id, confirmed.Status, confirmed.JobId, confirmed.RecordedDeposit });
        });

    public static Task<IResult> RecordBookingPayment(Guid id, HttpContext context, IConfiguration configuration,
        ISecretProvider secrets, StudioDatabase database, BookingStore bookings, NotificationService notifications) =>
        ConfirmPayment<RecordPaymentConfirmationRequest>(context, configuration, secrets, database, request => request.Provider, request =>
        {
            var booking = bookings.Get(id) ?? throw new KeyNotFoundException();
            var payment = bookings.RecordPayment(id, request, out bool posted);
            if (posted)
                notifications.PublishToAll("PaymentChanged", $"Payment received: {booking.ClientName}",
                    $"{payment.Currency} {payment.Amount:N2} via {payment.Provider}.", "Booking", id.ToString("D"));
            return Results.Ok(payment);
        });

    private static async Task<IResult> ConfirmPayment<T>(HttpContext context, IConfiguration configuration,
        ISecretProvider secrets, StudioDatabase database, Func<T, string?> provider, Func<T, IResult> post) where T : class
    {
        try
        {
            if (ExternalIntegrationIsolation.Enabled(configuration))
                return Results.NotFound();
            var body = await PublicV1Endpoints.Body(context);
            var security = new PublicV1Security(configuration, secrets, database);
            var client = await security.Integration(context, "payments.confirm", body);
            var payment = JsonSerializer.Deserialize<T>(body, PublicV1Store.Json) ?? throw new JsonException();
            var expected = configuration[$"BookingApi:Clients:{client}:VerifiedPaymentProvider"];
            if (string.IsNullOrWhiteSpace(expected) || !string.Equals(expected.Trim(), provider(payment)?.Trim(), StringComparison.OrdinalIgnoreCase))
                return Results.StatusCode(StatusCodes.Status403Forbidden);
            return RegisterEndpoints.Run(() => post(payment));
        }
        catch (PublicApiException error)
        {
            return Results.Json(new PublicV1Error(error.Code, error.Message, context.TraceIdentifier), statusCode: error.Status);
        }
        catch (JsonException)
        {
            return Results.BadRequest(new { error = "Supply a valid payment confirmation." });
        }
    }

    public static IResult Create(CreateBookingIntakeRequest request,HttpContext context,BookingApiAuthenticator security,StudioDatabase database,WorkspaceStore workspaces,IConfiguration configuration)
    {
        if(!security.IsAuthorized(context))return Results.Unauthorized();
        try
        {
            if(string.IsNullOrWhiteSpace(request.ExternalBookingId))throw new ArgumentException("A stable external booking reference is required for safe retries.");
            if(request.EndsAt<=request.StartsAt || request.StartsAt==default)throw new ArgumentException("Choose a valid start and end time.");
            StudioWorkspaceDefinition? workspace=request.WorkspaceId.HasValue?workspaces.Get(request.WorkspaceId.Value):
                string.IsNullOrWhiteSpace(request.Destination)?null:workspaces.FindByRouteKey(request.Destination)??workspaces.FindByAddress(request.Destination);
            if(workspace is null||!workspace.IsEnabled)workspace=workspaces.Get(WorkflowRules.UnassignedWorkspaceId)??throw new InvalidOperationException("Unassigned Workspace was not initialized.");
            decimal deposit=configuration.GetValue<decimal?>("BookingApi:RequiredDeposit")??0;
            deposit=Math.Max(0,deposit);
            var pending=new PendingBookingRequest(workspace.Id,request.ClientName,request.ClientEmail,request.SessionType,
                DateOnly.FromDateTime(request.StartsAt.DateTime),deposit,"JMD",request.Notes,null,null,request.ExternalBookingId,
                request.StartsAt.ToUniversalTime(),request.EndsAt.ToUniversalTime(),request.Location,request.ClientPhone,request.Destination,"Web site",Source:"Website");
            FrontDeskRequest result=new FrontDeskBookingRequestStore(database).Create(pending,"Website booking");
            return Results.Created($"/api/public/booking-requests/{result.Id}",new{bookingRequestId=result.Id,result.Status,result.JobId,result.Request.RequiredDeposit,result.RecordedDeposit});
        }
        catch(ArgumentException e){return Results.BadRequest(new{error=e.Message});}
    }
}

