using Common.Storage;
using Aegis.Studio.Web.WorkDay;
using System.Security.Claims;
using System.Text.Json;
using Aegis.Studio.Web.Operations;
using Aegis.Studio.Web.Persistence;
using Npgsql;
namespace Aegis.Studio.Web.Workflow;

public static class WorkflowEndpoints
{
    public static void MapConnectedWorkflow(this WebApplication app)
    {
        app.MapGet("/api/jobs/{job:guid}/photographer-reports",(Guid job,ClaimsPrincipal user,WorkflowStore workflow,JobAccessService access,StudioDatabase db)=>Run(()=>
        {
            if(!access.HasPermission(user,job,"ViewJob"))throw new UnauthorizedAccessException();
            using var c=db.OpenConnection();using var q=WorkflowStore.Command(c,null,"select e.id,p.user_name,p.display_name,coalesce(s.status,'Assigned'),coalesce(s.version,0),e.title from studio_schedule_entries e join studio_schedule_entry_resources er on er.entry_id=e.id join studio_photographers p on p.schedule_resource_id=er.resource_id left join studio_workday_photographer_state s on s.assignment_id=e.id and lower(s.user_name)=lower(p.user_name) where e.job_id=$1 and e.status<>'Cancelled' and p.is_active and ($2 or lower(p.user_name)=lower($3)) order by e.starts_at_utc,p.user_name",job,workflow.CanManage(user,job),WorkflowStore.Name(user));
            using var r=q.ExecuteReader();var rows=new List<object>();while(r.Read())rows.Add(new{assignmentId=r.GetGuid(0),userName=r.GetString(1),displayName=r.GetString(2),status=r.GetString(3),version=r.GetInt64(4),title=r.GetString(5)});return Results.Ok(rows);
        })).RequireAuthorization();
        app.MapPost("/api/jobs/{job:guid}/photographer-reports",(Guid job,ManualPhotographerReport report,ClaimsPrincipal user,WorkflowStore workflow,JobAccessService access,StudioDatabase db,WorkDayStore workday)=>Run(()=>
        {
            string actor=WorkflowStore.Name(user);
            if(!access.HasPermission(user,job,"ViewJob")||(!workflow.CanManage(user,job)&&!actor.Equals(report.Photographer,StringComparison.OrdinalIgnoreCase)))throw new UnauthorizedAccessException();
            using var c=db.OpenConnection();if(!WorkflowStore.Exists(c,null,"select exists(select 1 from studio_schedule_entries where id=$1 and job_id=$2)",report.Operation.AssignmentId,job))throw new ArgumentException("Choose an assignment in this Job.");
            var result=workday.Apply(report.Photographer,report.Operation,actor,report.Reason);
            return result.State==WorkDayOperationState.Conflict?Results.Conflict(result):Results.Ok(result);
        })).RequireAuthorization();
        app.MapGet("/api/workflow/capabilities",(ClaimsPrincipal user,WorkflowStore store)=>Results.Ok(new{operations=store.IsOperations(user),frontDesk=store.IsFrontDesk(user),finance=store.IsFinance(user),production=store.IsProductionManager(user)})).RequireAuthorization();
        app.MapGet("/api/operations-management",(ClaimsPrincipal user,WorkflowStore store,StudioDatabase db)=>Run(()=>
        {
            // Everyone may inspect their accessible operational jobs; override requests
            // remain visible only to Operations Managers.
            var canDecide=store.IsOperations(user);
            if(!canDecide)return Results.Ok(new{userName=WorkflowStore.Name(user),canDecideOverrides=false,overrideRequests=Array.Empty<object>(),jobs=store.Monitor(user)});
            using var c=db.OpenConnection();
            using var q=WorkflowStore.Command(c,null,"select coalesce(jsonb_agg(to_jsonb(r) order by created_at_utc desc),'[]'::jsonb)::text from (select r.*,j.title from studio_booking_override_requests r join studio_jobs j on j.id=r.job_id order by r.created_at_utc desc limit 250) r");
            return Results.Ok(new{userName=WorkflowStore.Name(user),canDecideOverrides=true,overrideRequests=JsonSerializer.Deserialize<JsonElement>((string)q.ExecuteScalar()!),jobs=store.Monitor(user)});
        })).RequireAuthorization();
        app.MapGet("/api/workflow/jobs",(ClaimsPrincipal user,WorkflowStore store)=>Results.Ok(store.Monitor(user))).RequireAuthorization();
        app.MapGet("/api/jobs/{job:guid}/connected-workflow",(Guid job,ClaimsPrincipal user,WorkflowStore store)=>Run(()=>Results.Ok(store.View(job,user)))).RequireAuthorization();
        app.MapPost("/api/jobs/{job:guid}/connected-workflow",(Guid job,WorkflowCommand request,ClaimsPrincipal user,WorkflowStore store)=>Run(()=>request.Action=="publish"?Results.BadRequest(new{error="Publish approved collections through Job Gallery."}):Results.Ok(store.Execute(job,request,user)))).RequireAuthorization();
        app.MapGet("/api/workflow/workspaces",(ClaimsPrincipal user,WorkflowStore workflow,WorkspaceStore store)=>Results.Ok(store.GetAll().Where(w=>w.IsEnabled&&(workflow.IsFrontDesk(user)||workflow.Manager(user,w.Id))))).RequireAuthorization();
        app.MapGet("/api/workflow/assignment-requests",(ClaimsPrincipal user,WorkflowStore store,StudioDatabase db)=>
        {
            using var c=db.OpenConnection();using var q=WorkflowStore.Command(c,null,"select coalesce(jsonb_agg(to_jsonb(r) order by r.created_at_utc desc),'[]'::jsonb)::text from studio_workflow_assignment_requests r where lower(r.user_name)=lower($1) or r.job_id=any($2)",WorkflowStore.Name(user),store.Monitor(user).Select(x=>JsonSerializer.SerializeToElement(x).GetProperty("jobId").GetGuid()).Where(id=>store.CanManage(user,id)).ToArray());
            return Results.Ok(JsonSerializer.Deserialize<JsonElement>((string)q.ExecuteScalar()!));
        }).RequireAuthorization();
        app.MapGet("/api/workflow/transfer-requests",(ClaimsPrincipal user,WorkflowStore store,StudioDatabase db)=>
        {
            using var c=db.OpenConnection();
            using var q=WorkflowStore.Command(c,null,"select id,job_id,source_workspace_id,destination_workspace_id,requested_by,reason,status,created_at_utc from studio_workflow_transfer_requests where status='Pending' order by created_at_utc desc limit 250");
            using var reader=q.ExecuteReader();
            var pending=new List<object>();
            while(reader.Read())
            {
                var destination=reader.GetGuid(3);
                if(!store.Manager(user,destination))continue;
                pending.Add(new{id=reader.GetGuid(0),jobId=reader.GetGuid(1),sourceWorkspaceId=reader.GetGuid(2),destinationWorkspaceId=destination,requestedBy=reader.GetString(4),reason=reader.GetString(5),status=reader.GetString(6),createdAt=reader.GetFieldValue<DateTimeOffset>(7)});
            }
            return Results.Ok(pending);
        }).RequireAuthorization();
        app.MapGet("/api/jobs/{job:guid}/upload-batches",(Guid job,ClaimsPrincipal user,WorkflowStore store,StudioDatabase db)=>Run(()=>
        {
            if(!store.CanManage(user,job))throw new UnauthorizedAccessException();
            using var c=db.OpenConnection();
            using var q=WorkflowStore.Command(c,null,"select coalesce(jsonb_agg(to_jsonb(b) order by b.recorded_at_utc desc),'[]'::jsonb)::text from studio_workflow_upload_batches b where b.job_id=$1",job);
            return Results.Ok(JsonSerializer.Deserialize<JsonElement>((string)q.ExecuteScalar()!));
        })).RequireAuthorization();
        app.MapGet("/api/jobs/{job:guid}/delivery-requirements",(Guid job,ClaimsPrincipal user,WorkflowStore store,StudioDatabase db)=>Run(()=>
        {
            if(!store.CanManage(user,job))throw new UnauthorizedAccessException();
            using var c=db.OpenConnection();
            using var q=WorkflowStore.Command(c,null,"select coalesce(jsonb_agg(to_jsonb(r) order by r.created_at_utc),'[]'::jsonb)::text from studio_workflow_delivery_requirements r where r.job_id=$1",job);
            return Results.Ok(JsonSerializer.Deserialize<JsonElement>((string)q.ExecuteScalar()!));
        })).RequireAuthorization();
        var admin=app.MapGroup("/api/admin/connected-workflow").RequireAuthorization(policy=>policy.RequireRole("Administrator"));
        admin.MapGet("/configuration",(StudioDatabase db)=>
        {
            using var c=db.OpenConnection();return Results.Ok(JsonSerializer.Deserialize<JsonElement>((string)WorkflowStore.Scalar(c,null,"select jsonb_build_object('thresholds',coalesce((select jsonb_agg(to_jsonb(t)) from studio_workflow_thresholds t),'[]'::jsonb),'audiences',coalesce((select jsonb_agg(to_jsonb(a)) from studio_workflow_audiences a),'[]'::jsonb),'failures',coalesce((select jsonb_agg(to_jsonb(f)) from studio_workflow_delivery_failures f),'[]'::jsonb),'reconciliation',coalesce((select jsonb_agg(to_jsonb(r)) from studio_workflow_reconciliation r),'[]'::jsonb),'timingPolicy','Elapsed','timezone','America/Jamaica')::text")!));
        });
        // Read-only inventory; reset and recreation use the exclusive lifecycle below.
        admin.MapGet("/demo-data/preview",(StudioDatabase db)=>Run(()=>
        {
            using var c=db.OpenConnection();
            // Metadata only: never execute a destructive operation from an inventory endpoint.
            using var q=new NpgsqlCommand(@"select t.table_name,
                (select count(*) from information_schema.columns col where col.table_schema='public' and col.table_name=t.table_name) as columns,
                (select count(*) from pg_constraint fk
                   join pg_class child on child.oid=fk.conrelid
                   join pg_namespace ns on ns.oid=child.relnamespace
                  where fk.contype='f' and ns.nspname='public'
                    and fk.confrelid=to_regclass('public.'||quote_ident(t.table_name))) as inbound_foreign_keys
                from information_schema.tables t
                where t.table_schema='public' and t.table_type='BASE TABLE'
                  and t.table_name like 'studio_%'
                order by t.table_name",c);
            using var reader=q.ExecuteReader();
            var tables=new List<object>();
            while(reader.Read())tables.Add(new {table=reader.GetString(0),columns=reader.GetInt64(1),inboundForeignKeys=reader.GetInt64(2)});
            return Results.Ok(new {readyForReset=true,requiresExplicitDemoEnvironment=true,
                warning="Clear deletes Studio business records and stored files. System configuration and the permanent Unassigned workspace are preserved.",
                tables});
        }));
        admin.MapPost("/demo-data/generate",(DemoSeedCoordinator coordinator,ClaimsPrincipal user,IWebHostEnvironment environment,IConfiguration config,DemoResetConfirmation request)=>Run(()=>
        {
            if(!environment.IsDevelopment()&&!config.GetValue("DemoData:Enabled",false))return Results.NotFound();
            if(request.Confirmation!="REMOVE STUDIO DEMO DATA")return Results.BadRequest(new{error="Confirm clearing and recreating demo data."});
            var run=coordinator.Start(WorkflowStore.Name(user));
            return Results.Accepted($"/api/admin/demo/seed/{run.RunId}",run);
        }));
        admin.MapPost("/demo-data/remove",async (StudioDatabase db,IFileStorage storage,IWebHostEnvironment environment,IConfiguration config,DemoResetConfirmation request,CancellationToken cancellationToken)=>
        {
            if(!environment.IsDevelopment()&&!config.GetValue("DemoData:Enabled",false))return Results.NotFound();
            if(request.Confirmation!="REMOVE STUDIO DEMO DATA")return Results.BadRequest(new{error="Explicit confirmation is required."});
            try
            {
                using var maintenance = DemoMaintenance.EnterReset(db);
                using (var existingData = db.OpenConnection())
                    if (DemoJobScope.ContainsNonDemoJobs(existingData))
                        return StudioError.Conflict(
                            "This database contains jobs from outside the demo seed. Use a dedicated demo database to clear sample data.",
                            "demo_database_contains_other_jobs");
                return Results.Ok(await StudioFactoryReset.ExecuteAsync(db,storage,config,environment,null,cancellationToken));
            }
            catch(Exception e) when(e is InvalidOperationException or IOException or NpgsqlException)
            {
                return StudioError.Unexpected(e) with { Code = "demo_clear_failed", Error = "Studio could not finish clearing the demo data.",
                    NextStep = "Ask a Studio administrator to review the run reference and storage state before clearing again." };
            }
        });
        admin.MapPost("/demo-data/reset-and-generate",(DemoSeedCoordinator coordinator,ClaimsPrincipal user,IWebHostEnvironment environment,IConfiguration config,DemoResetConfirmation request)=>
        {
            if(!environment.IsDevelopment()&&!config.GetValue("DemoData:Enabled",false))return Results.NotFound();
            if(request.Confirmation!="REMOVE STUDIO DEMO DATA")return Results.BadRequest(new{error="Explicit confirmation is required."});
            try
            {
                var run=coordinator.Start(WorkflowStore.Name(user));
                return Results.Accepted($"/api/admin/demo/seed/{run.RunId}",run);
            }
            catch (InvalidOperationException e) { return StudioError.Conflict(e.Message,"demo_start_blocked"); }
            catch(Exception e) when(e is IOException or NpgsqlException)
            {
                return StudioError.Unexpected(e) with { Code = "demo_start_failed", Error = "Studio could not start the demo rebuild.",
                    NextStep = "Check the current demo run before requesting another rebuild. Share the reference if the issue persists." };
            }
        });
        admin.MapPut("/thresholds",(WorkflowThreshold request,ClaimsPrincipal user,StudioDatabase db)=>Run(()=>
        {
            WorkflowRules.ValidateThreshold(request);using var c=db.OpenConnection();using var tx=c.BeginTransaction();
            WorkflowStore.Sql(c,tx,"insert into studio_workflow_thresholds values($1,$2,$3) on conflict(stage) do update set warning_hours=excluded.warning_hours,overdue_hours=excluded.overdue_hours",request.Stage,request.WarningHours,request.OverdueHours);
            WorkflowStore.Sql(c,tx,"insert into studio_workflow_configuration_audit(id,action,actor,detail) values($1,'WorkflowThreshold',$2,$3::jsonb)",Guid.NewGuid(),WorkflowStore.Name(user),JsonSerializer.Serialize(request));tx.Commit();return Results.NoContent();
        }));
        admin.MapPut("/audiences",(WorkflowAudience request,StudioDatabase db)=>Run(()=>
        {
            if(request.Audience is not ("Front Desk" or "Production"))throw new ArgumentException("Choose Front Desk or Production.");
            if(request.Users.Any(x=>!new StudioEmployeeDirectoryStore(db).IsAssignable(x)))throw new ArgumentException("Choose active Studio employees.");
            using var c=db.OpenConnection();using var tx=c.BeginTransaction();WorkflowStore.Sql(c,tx,"delete from studio_workflow_audiences where audience=$1",request.Audience);
            foreach(var name in request.Users.Distinct(StringComparer.OrdinalIgnoreCase))WorkflowStore.Sql(c,tx,"insert into studio_workflow_audiences values($1,$2)",request.Audience,name.Trim().ToLowerInvariant());tx.Commit();return Results.NoContent();
        }));
    }
    internal static IResult Run(Func<IResult> action)
    {
        try { return action(); }
        catch (WorkflowConflictException e) { return StudioError.Conflict(e.Message,"workflow_changed"); }
        catch (UnauthorizedAccessException) { return Results.Forbid(); }
        catch (KeyNotFoundException) { return Results.NotFound(); }
        catch (ArgumentException e) { return StudioError.Validation(e.Message); }
        catch (InvalidOperationException e) { return StudioError.Conflict(e.Message,"workflow_prerequisite"); }
    }
}
public sealed record WorkflowAudience(string Audience,IReadOnlyList<string> Users);

// Timing/configuration recovery only. Delivery remains in the existing NotificationDeliveryWorker.
public sealed class WorkflowMonitorWorker(IServiceScopeFactory scopes,ILogger<WorkflowMonitorWorker> log):BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer=new PeriodicTimer(TimeSpan.FromMinutes(1));
        do
        {
            try
            {
                using var scope=scopes.CreateScope();var db=scope.ServiceProvider.GetRequiredService<StudioDatabase>();using var operation = Aegis.Studio.Web.Operations.DemoMaintenance.TryEnterOperation(db);
                if (operation is null) continue;
                using var c=db.OpenConnection();using var tx=c.BeginTransaction();
                if(!(bool)WorkflowStore.Scalar(c,tx,"select pg_try_advisory_xact_lock(hashtextextended('studio-workflow-monitor',0))")!){tx.Rollback();continue;}
                Aegis.Studio.Web.FrontDesk.StudioQuoteStore.ExpireCommercial(c,tx);
                // Unknown historical clocks do not trigger alerts; scheduled clocks use upcoming session deadlines.
                var rows=new List<(Guid Job,string Key,string Stage)>();
                using(var q=WorkflowStore.Command(c,tx,"""
                    select j.id,j.status,j.stage_entered_at_utc from studio_jobs j left join studio_workflow_thresholds t on t.stage=j.status
                    where j.stage_entered_at_utc is not null and j.status not in ('Completed','Cancelled') and
                    ((j.status not in ('Scheduled','Photography In Progress') and j.stage_entered_at_utc+(t.overdue_hours*interval '1 hour')<=now()) or
                     (j.status in ('Scheduled','Photography In Progress') and exists(select 1 from studio_workflow_sessions ws join studio_shoot_sessions s on s.id=ws.shoot_id where ws.job_id=j.id and ws.required and s.checked_out_at_utc is null and s.status<>'Cancelled' and s.planned_end_utc+interval '4 hours'<=now())))
                    """))using(var r=q.ExecuteReader()){while(r.Read())rows.Add((r.GetGuid(0),"overdue:"+r.GetGuid(0)+":"+r.GetFieldValue<DateTimeOffset>(2).ToUnixTimeMilliseconds(),r.GetString(1)));}
                foreach(var row in rows)WorkflowStore.Notify(c,tx,row.Job,row.Key,row.Stage=="Pending"?"Front Desk":row.Stage is "Awaiting Production Review" or "Active Production" or "Awaiting Approval"?"Production":"Manager","Overdue Job: "+row.Stage);
                var failures=new List<(Guid Job,string Key,string Audience,string Subject,string Body)>();
                using(var q=WorkflowStore.Command(c,tx,"select job_id,event_key,audience,subject,body from studio_workflow_delivery_failures order by created_at_utc limit 100"))using(var r=q.ExecuteReader()){while(r.Read())failures.Add((r.GetGuid(0),r.GetString(1),r.GetString(2),r.GetString(3),r.GetString(4)));}
                foreach(var f in failures)WorkflowStore.Sql(c,tx,"select studio_workflow_notify($1,$2,$3,$4,$5)",f.Job,f.Key,f.Audience,f.Subject,f.Body);
                // A recipient may lose their employment or email permission after queuing.
                // Cancel unsent workflow email before the existing delivery worker leases it.
                WorkflowStore.Sql(c,tx,"""
                    update studio_notifications n set status='Cancelled'
                    where n.workflow_event_key is not null and n.channel='Email' and n.status='Pending'
                      and (exists(select 1 from studio_employees e where lower(e.user_name)=lower(n.user_name) and not e.is_active)
                        or not exists(select 1 from studio_user_profiles p where lower(p.user_name)=lower(n.user_name)
                          and p.email_enabled and p.email is not null and lower(p.email)=lower(n.destination)))
                    """);
                tx.Commit();
            }
            catch(Exception e)when(!stoppingToken.IsCancellationRequested){log.LogError(e,"Workflow timing/recipient recovery failed; durable records retained for retry");}
        }while(await timer.WaitForNextTickAsync(stoppingToken));
    }
}

public sealed record DemoResetConfirmation(string Confirmation);

public sealed record ManualPhotographerReport(string Photographer,WorkDayOperationRequest Operation,string Reason);

