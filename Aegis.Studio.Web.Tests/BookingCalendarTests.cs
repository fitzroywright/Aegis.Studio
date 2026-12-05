using Aegis.Studio.Web.FrontDesk;
using Npgsql;
using Xunit;

namespace Aegis.Studio.Web.Tests;

public sealed class BookingCalendarTests
{
    [StudioPostgresFact]
    public void ActivePinsFollowTheCurrentScheduleAndRespectWorkspaceAndJobScope()
    {
        using var context = new IntegratedWorkflowTests.WorkflowContext();
        var pending = AddJob("Pending portraits");
        var inactive = AddJob("Cancelled portraits");
        var legacy = AddJob("Imported portraits");
        var standalone = AddJob("Scheduled portraits");
        Execute("""
            insert into studio_frontdesk_requests(id,workspace_id,job_id,status,payload,created_by) values
            (gen_random_uuid(),$1,$2,'Confirmed','{"title":"Family portraits","clientName":"Taylor family","eventDate":"2026-12-05","startsAtUtc":"2026-12-05T14:00:00Z","location":"BK"}','test'),
            (gen_random_uuid(),$1,$3,'Pending','{"title":"Birthday portraits","clientName":"Lewis family","eventDate":"2026-12-07","location":"BE"}','test'),
            (gen_random_uuid(),$1,$4,'Cancelled','{"title":"Cancelled portraits","clientName":"Other client","eventDate":"2026-12-07"}','test')
            """, context.Workspace, context.Job, pending, inactive);
        Execute("""
            insert into studio_schedule_entries(id,job_id,title,starts_at_utc,ends_at_utc,location,status,created_at_utc)
            values
            (gen_random_uuid(),$1,'Rescheduled session','2027-01-03 02:00Z','2027-01-03 03:00Z','BE','Scheduled',now()),
            (gen_random_uuid(),$1,'Cancelled slot','2026-12-04 15:00Z','2026-12-04 16:00Z','BK','Cancelled',now()),
            (gen_random_uuid(),$2,'Scheduled portraits','2026-12-09 14:00Z','2026-12-09 15:00Z','BK','Scheduled',now())
            """, context.Job, standalone);
        Execute("""
            insert into studio_bookings(id,job_id,workspace_id,client_name,client_email,session_type,starts_at_utc,ends_at_utc,location,source,status,created_at_utc)
            values (gen_random_uuid(),$1,$2,'Imported client','test@example.test','Imported portraits','2026-12-08 16:00Z','2026-12-08 17:00Z','BK',0,2,now())
            """, legacy, context.Workspace);

        var december = new DateOnly(2026,12,1);
        var january = december.AddMonths(1);
        var pins = BookingCalendar.ReadRange(context.Database, december, january, true, [], []);
        Assert.Collection(pins,
            pin =>
            {
                Assert.Equal(pending,pin.JobId);
                Assert.Equal(new DateOnly(2026,12,7),pin.Date);
                Assert.False(pin.Confirmed);
                Assert.Null(pin.StartsAtUtc);
            },
            pin => Assert.Equal(legacy,pin.JobId),
            pin => Assert.Equal(standalone,pin.JobId));
        var moved = Assert.Single(BookingCalendar.ReadRange(context.Database, january, january.AddMonths(1), true, [], []));
        Assert.Equal(context.Job,moved.JobId);
        Assert.Equal(new DateOnly(2027,1,2),moved.Date);
        Assert.Equal("BE",moved.Location);
        Assert.True(moved.Confirmed);
        Assert.Equal(pending,Assert.Single(BookingCalendar.ReadRange(context.Database, december, january, false, [context.Workspace], [pending])).JobId);
        Assert.Empty(BookingCalendar.ReadRange(context.Database, december, january, false, [], [pending]));

        Guid AddJob(string title)
        {
            var id = Guid.NewGuid();
            Execute("""
                insert into studio_jobs(id,workspace_id,conversation_id,title,client_name,status,created_at_utc)
                select $1,workspace_id,conversation_id,$2,client_name,'Pending',now() from studio_jobs where id=$3
                """, id, title, context.Job);
            return id;
        }

        void Execute(string statement, params object[] values)
        {
            using var command = new NpgsqlCommand(statement, context.Connection);
            foreach (object value in values) command.Parameters.AddWithValue(value);
            command.ExecuteNonQuery();
        }
    }
}
