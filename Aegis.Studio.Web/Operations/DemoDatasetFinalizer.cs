using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Production;
using Aegis.Studio.Web.Workflow;
using Common.Storage;
using Npgsql;

namespace Aegis.Studio.Web.Operations;

internal static class DemoDatasetFinalizer
{
    internal static void Complete(StudioDatabase database, IFileStorage storage, string actor, Action<DemoSeedProgress>? report)
    {
        report?.Invoke(new(99, "Validating demo", 0, 0, "Checking current workflows, ownership, subjects and stored photographs."));
        using var connection = database.OpenConnection();
        using (var transaction = connection.BeginTransaction())
        {
            Run("select set_config('studio.demo_seed','true',true)");
            Run("""
                update studio_jobs set status=case status
                  when 'New' then 'Pending' when 'Booking' then 'Pending' when 'Confirmed' then 'Needs Assignment'
                  when 'Needs Scheduling' then 'Awaiting Scheduling' when 'Photography' then 'Photography In Progress' when 'Shooting' then 'Photography In Progress'
                  when 'Shoot Complete' then 'Awaiting Upload' when 'In Production' then 'Active Production'
                  when 'Production' then 'Active Production' when 'QC' then 'Awaiting Approval'
                  when 'Printing' then 'Active Production' when 'Editing' then 'Active Production'
                  when 'Culling' then 'Active Production' when 'Retouching' then 'Active Production'
                  when 'Client Review' then 'Awaiting Approval' when 'Needs Review' then 'Awaiting Approval'
                  when 'Ready for Client' then 'Ready for Delivery' else status end;
                insert into studio_job_owner_assignments(id,job_id,assigned_to,assigned_by,status)
                  select md5('demo-owner:'||id)::uuid,id,job_lead,'demo-seed','Accepted' from studio_jobs where nullif(trim(job_lead),'') is not null;
                update studio_jobs set owner_assignment_id=md5('demo-owner:'||id)::uuid where nullif(trim(job_lead),'') is not null;
                insert into studio_media_galleries(id) select id from studio_jobs on conflict do nothing;
                insert into studio_media_collections(job_id,name) select id,'Unclassified' from studio_jobs on conflict do nothing;
                insert into studio_job_subjects(id,job_id,gallery_id,name,reference,notes,updated_by,collection_name,is_system)
                  select md5('demo-unclassified:'||id)::uuid,id,id,'Unclassified','','','demo-seed','Unclassified',true from studio_jobs
                  where not exists(select 1 from studio_job_subjects s where s.job_id=studio_jobs.id and s.is_system and lower(s.name)='unclassified');
                """);
            var jobs = new List<(Guid Id,string Title)>();
            using (var command = new NpgsqlCommand("select id,title from studio_jobs where not exists(select 1 from studio_job_template_instances t where t.job_id=studio_jobs.id) order by id", connection, transaction))
            using (var reader = command.ExecuteReader()) while (reader.Read()) jobs.Add((reader.GetGuid(0),reader.GetString(1)));
            foreach (var job in jobs)
            {
                using var command = new NpgsqlCommand("select id from studio_commercial_templates where kind='Job' and active and definition->>'name'=$1 limit 1", connection, transaction);
                command.Parameters.AddWithValue(DemoJobWorkflowGraphs.TemplateName(job.Title));
                Guid templateId = command.ExecuteScalar() is Guid id ? id : throw new InvalidOperationException("A matching demo Job Template was not created.");
                CommercialTemplateStore.ApplyNewJob(connection, transaction, job.Id, CommercialTemplateStore.Get(connection, transaction, templateId)!, Guid.NewGuid(), actor);
            }
            // Complete prerequisite graph tasks to match the actual Job stage. A
            // production job must not suggest photographing it again as its next step.
            Run("""
                update studio_job_activities a set status='Completed',started_at_utc=coalesce(a.started_at_utc,now()),completed_at_utc=coalesce(a.completed_at_utc,now()),blocked_reason=null
                from studio_jobs j where a.job_id=j.id and a.workflow_node_id is not null and (
                  j.status in ('Ready for Delivery','Delivered','Completed') and a.workflow_node_id<>'delivery'
                  or j.status in ('Delivered','Completed')
                  or j.status in ('Awaiting Upload','Awaiting Production Review','Active Production','Awaiting Approval','Changes Requested') and a.workflow_node_id in ('review','capture/shoot')
                  or j.status in ('Awaiting Production Review','Active Production','Awaiting Approval','Changes Requested') and a.workflow_node_id='capture/ingest'
                  or j.status='Awaiting Approval' and a.workflow_node_id in ('digital','retouch','print','quality'));
                update studio_jobs set correction_kind='Production',blocked_reason=coalesce(blocked_reason,'Client requested corrections to the edited photographs.') where status='Changes Requested';
                insert into studio_media_collections(job_id,name)
                  select distinct job_id,collection_name from studio_job_subjects where not is_system and nullif(trim(collection_name),'') is not null on conflict do nothing;
                insert into studio_media_collections(job_id,name)
                  select distinct job_id,collection_name from studio_job_asset_collections on conflict do nothing;
                """);
            var awaitingApproval = new List<(Guid Id, string Title)>();
            using (var command = new NpgsqlCommand("select j.id,j.title from studio_jobs j where j.status='Awaiting Approval' and " + DemoJobScope.Predicate, connection, transaction))
            using (var reader = command.ExecuteReader())
                while (reader.Read()) awaitingApproval.Add((reader.GetGuid(0), reader.GetString(1)));
            foreach (var job in awaitingApproval)
            {
                try
                {
                    JobGraphStore.GuardSourceReady(connection, transaction, job.Id);
                    if (!WorkflowStore.Exists(connection, transaction, """
                        select exists(select 1 from studio_workflow_submissions where job_id=$1 and kind='Finished' and status='Pending')
                        """, job.Id))
                        WorkflowStore.CreateSubmission(connection, transaction, job.Id, "Finished", actor);
                    WorkflowStore.ReadCurrentPendingSubmission(connection, transaction, job.Id, "Finished");
                }
                catch (ArgumentException error)
                {
                    throw new InvalidOperationException($"Demo job '{job.Title}' cannot be reviewed: {error.Message}", error);
                }
            }
            // Populate the authoritative staff directory, including operational task
            // owners. Do not overwrite the staff accounts preserved by factory reset.
            Run("""
                insert into studio_employees(user_name,display_name,is_active,is_assignable,source,workday_user_name)
                select user_name,display_name,true,true,'Demo',user_name from studio_workers where user_name like 'demo.%'
                on conflict(user_name) do nothing;
                insert into studio_employees(user_name,display_name,is_active,is_assignable,source)
                select distinct assigned_to,initcap(replace(substring(assigned_to from 6),'.',' ')),true,true,'Demo'
                  from studio_job_activities where assigned_to like 'demo.%'
                on conflict(user_name) do nothing;

                insert into studio_worker_types(code,display_name,can_be_primary,is_active)
                values
                  ('FRONT_DESK','Front Desk',false,true),
                  ('SCHEDULER','Scheduler',false,true),
                  ('MEDIA_INGEST','Media Ingest',false,true),
                  ('CULLING','Culling',false,true),
                  ('PRODUCTION','Production',false,true),
                  ('QUALITY_CONTROL','Quality Control',false,true),
                  ('ASSISTANT','Studio Assistant',false,true)
                on conflict(code) do update set display_name=excluded.display_name,is_active=true,updated_at_utc=now();

                insert into studio_workers(user_name,display_name,worker_type_code,is_active,updated_at_utc)
                select e.user_name,e.display_name,
                  case e.user_name
                    when 'demo.sam' then 'PHOTOGRAPHER' when 'demo.jason' then 'PHOTOGRAPHER'
                    when 'demo.anna' then 'PHOTOGRAPHER' when 'demo.michael' then 'PHOTOGRAPHER'
                    when 'demo.frontdesk' then 'FRONT_DESK' when 'demo.scheduler' then 'SCHEDULER'
                    when 'demo.ingest' then 'MEDIA_INGEST' when 'demo.culling' then 'CULLING'
                    when 'demo.edit' then 'EDITOR' when 'demo.retouch' then 'RETOUCHER'
                    when 'demo.qc' then 'QUALITY_CONTROL' when 'demo.production' then 'PRODUCTION'
                    when 'demo.delivery' then 'DELIVERY' when 'demo.editor' then 'EDITOR'
                    when 'demo.retoucher' then 'RETOUCHER' when 'demo.reviewer' then 'REVIEWER'
                    else 'ASSISTANT'
                  end,e.is_active,now()
                from studio_employees e where e.user_name like 'demo.%'
                on conflict(user_name) do update set
                  display_name=excluded.display_name,
                  worker_type_code=excluded.worker_type_code,
                  is_active=excluded.is_active,
                  updated_at_utc=now();

                with role_map(user_name,role_code) as (values
                  ('demo.sam','PHOTOGRAPHER'),('demo.sam','REVIEWER'),
                  ('demo.jason','PHOTOGRAPHER'),('demo.jason','SCHEDULER'),
                  ('demo.anna','PHOTOGRAPHER'),
                  ('demo.michael','PHOTOGRAPHER'),('demo.michael','EDITOR'),
                  ('demo.frontdesk','FRONT_DESK'),('demo.scheduler','SCHEDULER'),
                  ('demo.ingest','MEDIA_INGEST'),('demo.culling','CULLING'),
                  ('demo.edit','EDITOR'),('demo.retouch','RETOUCHER'),
                  ('demo.qc','QUALITY_CONTROL'),('demo.qc','REVIEWER'),
                  ('demo.production','PRODUCTION'),('demo.production','REVIEWER'),
                  ('demo.delivery','DELIVERY'),('demo.editor','EDITOR'),
                  ('demo.retoucher','RETOUCHER'),('demo.reviewer','REVIEWER')
                )
                insert into studio_worker_roles(user_name,role_code,is_active,updated_at_utc)
                select m.user_name,m.role_code,e.is_active,now()
                from role_map m join studio_employees e on e.user_name=m.user_name
                on conflict(user_name,role_code) do update set is_active=excluded.is_active,updated_at_utc=now();

                insert into studio_worker_roles(user_name,role_code,is_active,updated_at_utc)
                select e.user_name,'ASSISTANT',e.is_active,now()
                from studio_employees e
                where e.user_name like 'demo.%'
                  and not exists(select 1 from studio_worker_roles r where r.user_name=e.user_name)
                on conflict(user_name,role_code) do update set is_active=excluded.is_active,updated_at_utc=now();

                insert into studio_global_operational_role_members(role_id,user_name,display_name,is_active,created_at_utc,updated_at_utc)
                select r.id,e.user_name,e.display_name,e.is_active,now(),now()
                from studio_employees e cross join studio_global_operational_roles r
                where e.user_name like 'demo.%' and r.name='User'
                on conflict(role_id,user_name) do update set display_name=excluded.display_name,is_active=excluded.is_active,updated_at_utc=now();

                with access_map(user_name,role_name) as (values
                  ('demo.frontdesk','Front Desk'),
                  ('demo.scheduler','Operations Manager'),
                  ('demo.ingest','Media Custodian'),('demo.culling','Media Custodian'),
                  ('demo.editor','Production Manager'),('demo.edit','Production Manager'),
                  ('demo.retoucher','Production Manager'),('demo.retouch','Production Manager'),
                  ('demo.reviewer','Production Manager'),('demo.qc','Production Manager'),
                  ('demo.production','Production Manager'),('demo.delivery','Production Manager')
                )
                insert into studio_global_operational_role_members(role_id,user_name,display_name,is_active,created_at_utc,updated_at_utc)
                select r.id,e.user_name,e.display_name,e.is_active,now(),now()
                from access_map m join studio_employees e on e.user_name=m.user_name
                  join studio_global_operational_roles r on r.name=m.role_name
                on conflict(role_id,user_name) do update set display_name=excluded.display_name,is_active=excluded.is_active,updated_at_utc=now();
                """);
            transaction.Commit();
            void Run(string sql) { using var command = new NpgsqlCommand(sql, connection, transaction); command.ExecuteNonQuery(); }
        }
        using (var command = new NpgsqlCommand("select count(*) from studio_jobs where not(status=any($1))", connection))
        {
            command.Parameters.AddWithValue(WorkflowRules.Stages);
            if ((long)command.ExecuteScalar()! != 0) throw new InvalidOperationException("Demo contains unsupported Job stages.");
        }
        Check("select count(*) from studio_jobs j where " + DemoJobScope.Predicate + " and not exists(select 1 from studio_job_subjects s where s.job_id=j.id and not s.is_system and jsonb_array_length(coalesce(s.attributes#>'{sessionPlan,shots}','[]'::jsonb))>0)", "A demo job has no Session Plan requirements.");
        Check("select count(*) from studio_jobs j where j.job_lead is not null and not exists(select 1 from studio_job_owner_assignments a where a.id=j.owner_assignment_id and a.job_id=j.id)", "Demo ownership is incomplete.");
        Check("select count(*) from studio_jobs j where not exists(select 1 from studio_job_template_instances t where t.job_id=j.id)", "Demo template coverage is incomplete.");
        Check("select count(*) from studio_jobs where status='Changes Requested' and correction_kind not in ('Source','Production') or status='Changes Requested' and correction_kind is null", "Demo correction actions are incomplete.");
        Check("select count(*) from studio_job_subjects s where not s.is_system and nullif(trim(s.collection_name),'') is not null and not exists(select 1 from studio_media_collections c where c.job_id=s.job_id and c.name=s.collection_name)", "A Session Plan collection is missing from the demo gallery.");
        using (var command=new NpgsqlCommand("select j.id,j.title,count(m.asset_key)::int from studio_jobs j left join studio_media_assets m on m.job_id=j.id where " + DemoJobScope.Predicate + " group by j.id,j.title order by j.id",connection))
        using (var reader=command.ExecuteReader())
            while(reader.Read())
            {
                Guid jobId=reader.GetGuid(0);
                string title=reader.GetString(1);
                int actual=reader.GetInt32(2);
                int expected=DemoFullStudioData.ExpectedPhotoCount(jobId,title);
                if(actual<expected)
                    throw new InvalidOperationException($"Demo job '{title}' has {actual} photographs; its local photo category provides {expected} unique photographs.");
            }
        Check("select count(*) from studio_media_assets m where not exists(select 1 from studio_asset_versions v where v.job_id=m.job_id and v.asset_key=m.asset_key and v.size_bytes>0)", "A demo photograph has no stored version.");
        using (var command = new NpgsqlCommand("select count(*) from studio_production_items where source_version_id is not null", connection))
            if ((long)command.ExecuteScalar()! == 0) throw new InvalidOperationException("Approved-photo production examples are missing.");
        var paths = new List<string>();
        using (var command = new NpgsqlCommand("select distinct stored_path from studio_asset_versions", connection))
        using (var reader = command.ExecuteReader()) while (reader.Read()) paths.Add(reader.GetString(0));
        var versions = new PrefixedFileStorage(storage, "VersionStore");
        foreach (string path in paths)
            if (versions.GetMetadataAsync(path).GetAwaiter().GetResult() is not { Length: > 0 })
                throw new InvalidOperationException("A generated demo photograph is missing from storage.");
        void Check(string sql, string error)
        { using var command = new NpgsqlCommand(sql, connection); if ((long)command.ExecuteScalar()! != 0) throw new InvalidOperationException(error); }
    }
}
