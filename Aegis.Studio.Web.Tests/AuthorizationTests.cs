using System.Text.Json;
using Aegis.Studio.Web.Operations;
using Xunit;

namespace Aegis.Studio.Web.Tests;

public sealed class AuthorizationTests
{
    [Theory]
    [InlineData("/api/auth/login")]
    [InlineData("/api/auth/options")]
    [InlineData("/api/engineering/diagnostics/run")]
    [InlineData("/api/engineering/diagnostics/runs")]
    [InlineData("/api/engineering/diagnostics/runs/{runId:guid}")]
    [InlineData("/api/engineering/diagnostics/runs/{runId:guid}/resolve")]
    public void ApprovedAnonymousRoutesAreExplicit(string route)
    {
        Assert.True(AuthorizationAuditPolicy.IsApprovedAnonymousPath(route));
    }

    [Theory]
    [InlineData("/api/workspaces")]
    [InlineData("/api/jobs")]
    [InlineData("/api/security/roles")]
    [InlineData("/api/workflows")]
    [InlineData("/api/schedule/entries")]
    [InlineData("/api/bookings")]
    [InlineData("/api/bookings/{id:guid}")]
    public void InternalRoutesAreNotApprovedAnonymous(string route)
    {
        Assert.False(AuthorizationAuditPolicy.IsApprovedAnonymousPath(route));
    }

    [Theory]
    [InlineData("/api/bookings/{id:guid}/payment-confirmations")]
    [InlineData("/api/public/booking-requests")]
    [InlineData("/api/public/booking-requests/{id:guid}")]
    [InlineData("/api/public/booking-requests/{id:guid}/payment-confirmations")]
    public void RetiredBookingAliasesAreAbsentFromTheAnonymousInventory(string route)
    {
        Assert.False(AuthorizationAuditPolicy.IsApprovedAnonymousPath(route));
    }

    [Fact]
    public void WorkspaceAdminPresetContainsEveryWorkspacePermission()
    {
        WorkspacePermissionSet permissions = WorkspacePermissionSet.Full;
        Assert.True(permissions.AccessWorkspace && permissions.View && permissions.ReplyRequester && permissions.ViewAttachments && permissions.AddAttachments);
        Assert.True(permissions.CreateJob && permissions.EditJob && permissions.ManageSchedule && permissions.ManageProduction && permissions.NotifyMembers);
        Assert.True(permissions.SendAsSelf);
        Assert.True(permissions.EditWorkspace && permissions.ManageMembers && permissions.AdminWorkspace);
    }

    [Fact]
    public void WorkspaceMemberManagerCannotGrantWorkspaceAdminBeyondOwnRights()
    {
        WorkspacePermissionSet caller = new(true,true,true,true,true,true,true,true,true,true,false,true,false,false);
        Assert.False(WorkspaceAccessEndpoints.PermissionsWithin(WorkspacePermissionSet.Full, caller));
        Assert.True(WorkspaceAccessEndpoints.PermissionsWithin(WorkspacePermissionSet.ViewOnly, caller));
    }

    [Fact]
    public void JobManagerDoesNotImplicitlyGainRefundVoidPermission()
    {
        Assert.False(JobPermissionSet.JobManager.RefundVoidPos);
        Assert.True(JobPermissionSet.Full.RefundVoidPos);
    }

    [Fact]
    public void JobManagerCannotGrantRefundVoidOrAdminBeyondOwnRights()
    {
        Assert.False(JobAccessEndpoints.PermissionsWithin(JobPermissionSet.Full, JobPermissionSet.JobManager));
        Assert.True(JobAccessEndpoints.PermissionsWithin(JobPermissionSet.Viewer, JobPermissionSet.JobManager));
    }

    [Fact]
    public void AssignedPhotographerJobStaffHasFieldPermissionsWithoutWorkspaceAdminPowers()
    {
        JobPermissionSet permissions = JobPermissionSet.JobStaff;

        Assert.True(permissions.AccessJob);
        Assert.True(permissions.ViewJob);
        Assert.True(permissions.ViewConversation);
        Assert.True(permissions.ViewAttachments);
        Assert.True(permissions.AddAttachments);
        Assert.True(permissions.ManageSchedule);
        Assert.True(permissions.ManageProduction);

        Assert.False(permissions.AdminJob);
        Assert.False(permissions.ManageJobMembers);
        Assert.False(permissions.ViewFinancials);
        Assert.False(permissions.RecordFinancialActivity);
        Assert.False(permissions.UsePos);
        Assert.False(permissions.RefundVoidPos);
    }

    [Fact]
    public void JobStaffCanReplyToAssignedJobThroughWorkspaceIdentity()
    {
        Assert.True(JobPermissionSet.JobStaff.ReplyRequester);
        Assert.False(JobPermissionSet.JobStaff.AdminJob);
    }

    [Fact]
    public void WorkspaceManagerCanOperateWorkspaceWithoutBecomingWorkspaceAdmin()
    {
        WorkspacePermissionSet manager = WorkspacePermissionSet.Manager;
        Assert.True(manager.AccessWorkspace);
        Assert.True(manager.View);
        Assert.True(manager.ReplyRequester);
        Assert.True(manager.ManageSchedule);
        Assert.True(manager.ManageProduction);
        Assert.True(manager.ManageMembers);
        Assert.True(manager.SendAsSelf);
        Assert.False(manager.AdminWorkspace);
    }

    [Fact]
    public void WorkspaceManagerCannotDelegateWorkspaceAdmin()
    {
        Assert.False(WorkspaceAccessEndpoints.PermissionsWithin(WorkspacePermissionSet.Full, WorkspacePermissionSet.Manager));
    }

    [Fact]
    public void ReusableRolePermissionJsonRoundTrips()
    {
        string json = JsonSerializer.Serialize(WorkspacePermissionSet.ViewOnly);
        WorkspacePermissionSet? value = JsonSerializer.Deserialize<WorkspacePermissionSet>(json);
        Assert.NotNull(value);
        Assert.True(value!.AccessWorkspace);
        Assert.True(value.View);
        Assert.False(value.EditWorkspace);
    }
}
