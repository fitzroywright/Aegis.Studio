using Aegis.Studio.Application.EmailRouting;
using Aegis.Studio.Web.Operations;

namespace Aegis.Studio.Web.Email;

public sealed class ConfiguredEmailRouter : IInboundEmailRouter
{
    private const string RouteHeaderName = "X-Aegis-Route";
    private readonly WorkspaceStore workspaces;

    public ConfiguredEmailRouter(WorkspaceStore workspaces)
    {
        this.workspaces = workspaces;
    }

    public EmailRouteResult Route(InboundEmail email)
    {
        var matches = MatchWorkspaces(email.ToAddresses);
        if (matches.Count == 0)
        {
            matches = MatchWorkspaces(email.CcAddresses);
        }

        if (matches.Count > 1 &&
            email.InternetHeaders.TryGetValue(RouteHeaderName, out string? routeKey) &&
            !string.IsNullOrWhiteSpace(routeKey))
        {
            var headerMatch = workspaces.FindByRouteKey(routeKey);
            if (headerMatch is not null && matches.Any(workspace => workspace.Id == headerMatch.Id))
            {
                return Routed(headerMatch);
            }
        }

        if (matches.Count == 1)
        {
            return Routed(matches[0]);
        }

        if (matches.Count > 1)
        {
            return new EmailRouteResult(false, null, null, null, "Multiple persisted workspace routes matched this message. Manual review is required.");
        }

        return new EmailRouteResult(false, null, null, null, "No persisted workspace route matched To, Cc or X-Aegis-Route.");
    }

    private List<StudioWorkspaceDefinition> MatchWorkspaces(IEnumerable<string> addresses)
        => addresses
            .Select(StudioEmailRouting.NormalizeAddress)
            .Where(address => !string.IsNullOrEmpty(address))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .Select(workspaces.FindByAddress)
            .OfType<StudioWorkspaceDefinition>()
            .DistinctBy(workspace => workspace.Id)
            .ToList();

    private static EmailRouteResult Routed(StudioWorkspaceDefinition workspace)
        => new(true, workspace.Id, workspace.Name, workspace.EmailAddress, null);
}

