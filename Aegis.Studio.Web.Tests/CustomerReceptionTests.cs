using System.Security.Claims;
using Aegis.Studio.Web.FrontDesk;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Production;
using Aegis.Studio.Web.Scheduling;
using Aegis.Studio.Web.WorkDay;
using Microsoft.Extensions.Configuration;
using Npgsql;
using Xunit;

namespace Aegis.Studio.Web.Tests;

public sealed class CustomerReceptionTests
{
    [StudioPostgresFact]
    public async Task ReceptionTransitionsUseTheSamePhotographerStateAsWorkDay()
    {
        using var fixture = new ReceptionFixture();
        var reception = fixture.Reception;
        var date = fixture.Date;
        var job = fixture.Job;
        var expected = Assert.Single(reception.ReadDay(date, true));
        Assert.Equal("Expected", expected.Stage);
        Assert.False(Assert.Single(reception.ReadDay(date, false)).CanRecord);
        Assert.Throws<InvalidOperationException>(() => reception.Record(job, new(Guid.NewGuid(), date, "Handover"), "Desk"));
        Assert.Throws<InvalidOperationException>(() => reception.Record(job, new(Guid.NewGuid(), date.AddDays(1), "Arrive"), "Desk"));

        var arrival = new ReceptionCommand(Guid.NewGuid(), date, "Arrive");
        var concurrent = await Task.WhenAll(Enumerable.Range(0, 2)
            .Select(_ => Task.Run(() => reception.Record(job, arrival, "Desk"))));
        Assert.All(concurrent, result => Assert.Equal("Arrived", result.Stage));
        var arrived = concurrent[0];
        Assert.NotNull(arrived.ArrivedAtUtc);
        Assert.Null(arrived.HandoverAtUtc);
        Assert.Throws<InvalidOperationException>(() => reception.Record(job, arrival with { Action = "Depart" }, "Desk"));

        var handover = reception.Record(job, new(Guid.NewGuid(), date, "Handover"), "Desk");
        Assert.Equal("With Photographer", handover.Stage);
        Assert.Equal(2, handover.Photographers);
        Assert.Equal(new[] { "photographer-a", "photographer-b" }, handover.HandoverTo);
        Assert.True(handover.HandoverAtUtc >= arrived.ArrivedAtUtc);
        Assert.Null(handover.StartedAtUtc);
        Assert.Equal("Scheduled", fixture.JobStatus());

        var start = new ReceptionCommand(Guid.NewGuid(), date, "Start");
        var started = reception.Record(job, start, "Desk");
        Assert.Equal("Photography In Progress", started.Stage);
        Assert.True(started.StartedAtUtc >= handover.HandoverAtUtc);
        Assert.Equal(started.StartedAtUtc, reception.Record(job, start, "Desk").StartedAtUtc);
        Assert.Equal(2L, fixture.Scalar("""
            select count(*) from studio_workday_operations where kind='StartSession' and recorded_by='Desk'
            """));
        Assert.Equal("Photography In Progress", fixture.JobStatus());
        Assert.Throws<InvalidOperationException>(() => reception.Record(job, new(Guid.NewGuid(), date, "Depart"), "Desk"));

        var workDayComplete = new WorkDayOperationRequest(Guid.NewGuid(), WorkDayOperationKind.CompleteSession,
            fixture.Assignment, DateTimeOffset.UtcNow, "WorkDay", null, null, null, 1);
        Assert.Equal(WorkDayOperationState.Acknowledged, fixture.WorkDay.Apply("photographer-a", workDayComplete).State);
        Assert.Equal("Photography In Progress", Assert.Single(reception.ReadDay(date, true)).Stage);
        Assert.Null(fixture.Shoot().CheckedOutAtUtc);

        var finished = reception.Record(job, new(Guid.NewGuid(), date, "Complete"), "Desk");
        Assert.Equal("Ready to Leave", finished.Stage);
        Assert.True(finished.FinishedAtUtc >= started.StartedAtUtc);
        Assert.Equal(finished.FinishedAtUtc, fixture.Shoot().CheckedOutAtUtc);
        Assert.Equal("Awaiting Upload", fixture.JobStatus());
        Assert.Equal(2L, fixture.Scalar("select count(*) from studio_workday_operations where kind='CompleteSession'"));
        Assert.Equal(1L, fixture.Scalar("select count(*) from studio_workday_operations where kind='CompleteSession' and recorded_by='Desk'"));

        var depart = new ReceptionCommand(Guid.NewGuid(), date, "Depart");
        var departed = reception.Record(job, depart, "Desk");
        Assert.Equal("Departed", departed.Stage);
        Assert.True(departed.DepartedAtUtc >= finished.FinishedAtUtc);
        Assert.Equal("Departed", reception.Record(job, depart, "Desk").Stage);
        Assert.Equal("Awaiting Upload", fixture.JobStatus());
        Assert.Equal(5L, fixture.Scalar("select count(*) from studio_frontdesk_reception_events"));
        Assert.Equal(5L, fixture.Scalar("""
            select count(*) from studio_operational_audit a
            join studio_frontdesk_reception_events r on r.operation_id=a.id where a.user_name='Desk'
            """));
    }

    [StudioPostgresFact]
    public void EarlierWorkDayStartAndLegacyCheckInRemainVisibleWithoutDuplicateEvents()
    {
        using var fixture = new ReceptionFixture();
        var legacy = fixture.Date.ToDateTime(new TimeOnly(14, 0), DateTimeKind.Utc);
        fixture.Execute("""
            insert into studio_operational_audit(id,job_id,action,user_name,detail,created_at_utc)
            values($1,$2,'FrontDeskCheckIn','Desk','Legacy arrival',$3)
            """, Guid.NewGuid(), fixture.Job, new DateTimeOffset(legacy));
        var arrived = Assert.Single(fixture.Reception.ReadDay(fixture.Date, true));
        Assert.Equal("Arrived", arrived.Stage);
        Assert.Equal(new DateTimeOffset(legacy), arrived.ArrivedAtUtc);

        WorkDayOperationRequest Report(WorkDayOperationKind kind, long version) =>
            new(Guid.NewGuid(), kind, fixture.Assignment, DateTimeOffset.UtcNow, "WorkDay", null, null, null, version);
        foreach (var operation in new[] { Report(WorkDayOperationKind.AcceptAssignment, 0), Report(WorkDayOperationKind.Arrive, 1),
                     Report(WorkDayOperationKind.StartSession, 2) })
            Assert.Equal(WorkDayOperationState.Acknowledged, fixture.WorkDay.Apply("photographer-a", operation).State);
        var inProgress = Assert.Single(fixture.Reception.ReadDay(fixture.Date, true));
        Assert.Equal("Photography In Progress", inProgress.Stage);
        Assert.Null(inProgress.HandoverAtUtc);
        Assert.True(inProgress.CanStart);
        Assert.False(inProgress.CanComplete);
        var remaining = fixture.Reception.Record(fixture.Job, new(Guid.NewGuid(), fixture.Date, "Start"), "Desk");
        Assert.Equal(inProgress.StartedAtUtc, remaining.StartedAtUtc);
        Assert.True(remaining.CanComplete);
        Assert.Equal(2L, fixture.Scalar("select count(*) from studio_workday_operations where kind='StartSession'"));
    }

    [StudioPostgresFact]
    public void ReceptionChangesRequireAFrontDeskOrOperationsRole()
    {
        using var context = new IntegratedWorkflowTests.WorkflowContext();
        var roles = new GlobalOperationalRoleStore(context.Database);
        roles.EnsureSchema();
        ClaimsPrincipal Staff(string role) => new(new ClaimsIdentity(
            [new(ClaimTypes.Name, "staff"), new(ClaimTypes.Role, role)], "Tests"));

        Assert.True(StudioOperationsEnhancements.CanRecordReception(Staff(StudioRoleNames.FrontDesk), roles));
        Assert.True(StudioOperationsEnhancements.CanRecordReception(Staff(StudioRoleNames.OperationsManager), roles));
        Assert.True(StudioOperationsEnhancements.CanRecordReception(Staff(StudioRoleNames.Administrator), roles));
        Assert.False(StudioOperationsEnhancements.CanRecordReception(Staff(StudioRoleNames.FinanceManager), roles));
        Assert.False(StudioOperationsEnhancements.CanRecordReception(Staff(StudioRoleNames.ProductionManager), roles));
    }

    private sealed class ReceptionFixture : IDisposable
    {
        private readonly IntegratedWorkflowTests.WorkflowContext context = new();
        public WorkDayStore WorkDay { get; }
        public CustomerReceptionStore Reception { get; }
        public Guid Assignment { get; }
        public Guid Job => context.Job;
        public DateOnly Date { get; }

        public ReceptionFixture()
        {
            var db = context.Database;
            WorkDay = new(db);
            WorkDay.EnsureSchema();
            Execute(CustomerReceptionStore.Schema);
            Reception = new(db, WorkDay);
            var photographers = new PhotographerStore(db);
            var a = photographers.Save(new("photographer-a", "Photographer A", "Employee", true, [], null));
            var b = photographers.Save(new("photographer-b", "Photographer B", "Employee", true, [], null));
            var call = DateTimeOffset.UtcNow.AddMinutes(10);
            Date = CustomerReceptionStore.BusinessDate(call);
            var schedule = new ScheduleStore(db, new ConfigurationBuilder().Build());
            Assignment = schedule.Create(new(Job, null, "Photography", call, call.AddHours(1),
                "Studio", "Scheduled", null, [a.ScheduleResourceId, b.ScheduleResourceId])).Id;
            var shoot = new OperationalWorkStore(db).CreateShoot(Job,
                new(Assignment, a.UserName, b.UserName, call, call.AddHours(1), "Studio", null, null), "Manager");
            Execute("""
                create table studio_workflow_sessions(id uuid primary key,job_id uuid,shoot_id uuid,required boolean);
                create function studio_workflow_notify(uuid,text,text,text,text) returns void language plpgsql as 'begin return; end';
                """);
            Execute("insert into studio_workflow_sessions values($1,$2,$3,true)", Guid.NewGuid(), Job, shoot.Id);
            Execute("update studio_jobs set status='Scheduled',event_date=$2 where id=$1", Job, Date);
        }

        public ShootSession Shoot() => new OperationalWorkStore(context.Database).GetShoots(Job).Single();

        public string JobStatus() => (string)Scalar("select status from studio_jobs where id=$1", Job)!;

        public object? Scalar(string sql, params object[] args)
        {
            using var q = Command(sql, args);
            return q.ExecuteScalar();
        }

        public void Execute(string sql, params object[] args)
        {
            using var q = Command(sql, args);
            q.ExecuteNonQuery();
        }

        private NpgsqlCommand Command(string sql, object[] args)
        {
            var q = new NpgsqlCommand(sql, context.Connection);
            foreach (var arg in args) q.Parameters.AddWithValue(arg);
            return q;
        }

        public void Dispose() => context.Dispose();
    }
}
