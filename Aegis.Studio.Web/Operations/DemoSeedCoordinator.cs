using Aegis.Studio.Web.FrontDesk;
using Aegis.Studio.Web.Authentication;
using Aegis.Studio.Web.Persistence;
using Common.Security.Abstractions;
using Common.Security.Authenticators;
using Common.Storage;
using Npgsql;
using Aegis.Studio.Web.Workflow;

namespace Aegis.Studio.Web.Operations;

public sealed record DemoSeedRunStatus(
    Guid RunId,
    string Status,
    int Percent,
    string Stage,
    int Current,
    int Total,
    string Message,
    DateTimeOffset StartedAtUtc,
    DateTimeOffset UpdatedAtUtc,
    DateTimeOffset? CompletedAtUtc = null)
{
    public bool Completed => Status == "Completed";
    public bool Failed => Status == "Failed";
}

public sealed class DemoSeedCoordinator
{
    private readonly StudioDatabase database;
    private readonly IFileStorage storage;
    private readonly ILogger<DemoSeedCoordinator> logger;
    private readonly IConfiguration configuration;
    private readonly IWebHostEnvironment environment;
    private readonly IAccountStore accounts;
    private readonly object gate = new();
    private Guid? activeRunId;
    private Task? activeTask;
    private bool schemaReady;

    public DemoSeedCoordinator(StudioDatabase database, IFileStorage storage, ILogger<DemoSeedCoordinator> logger, IConfiguration configuration, IWebHostEnvironment environment, IAccountStore accounts)
    {
        this.database = database;
        this.storage = storage;
        this.logger = logger;
        this.configuration = configuration;
        this.environment = environment;
        this.accounts = accounts;
    }

    public DemoSeedRunStatus Start(string login)
    {
        EnsureSchema();
        lock (gate)
        {
            if (activeTask is { IsCompleted: false } && activeRunId is not null)
            {
                throw new InvalidOperationException("A demo recreation is already running. Wait for it to finish before starting another.");
            }
            var reservation = DemoMaintenance.ReserveReset(database);
            try
            {
                DemoSeedRunStatus? existing = ReadLatestRunning();
                if (existing is not null)
                {
                    // A process restart can leave a persisted Running row with no worker.
                    // Mark it interrupted; the next run clears and recreates the dataset.
                    MarkInterrupted(existing.RunId);
                }

                Guid id = Guid.NewGuid();
                DateTimeOffset now = DateTimeOffset.UtcNow;
                var initial = new DemoSeedRunStatus(id, "Running", 0, "Preparing", 0, 0,
                    "Demo recreation has started on the server.", now, now);
                Write(initial);
                activeRunId = id;
                activeTask = Task.Run(() => Run(id, login, now, reservation));
                return initial;
            }
            catch { reservation.Dispose(); throw; }
        }
    }

    public DemoSeedRunStatus? Get(Guid runId)
    {
        EnsureSchema();
        using var c = database.OpenConnection();
        using var cmd = new NpgsqlCommand("""
            select run_id,status,percent,stage,current_item,total_items,message,
                   started_at_utc,updated_at_utc,completed_at_utc
            from studio_demo_seed_runs where run_id=$1
            """, c);
        cmd.Parameters.AddWithValue(runId);
        using var r = cmd.ExecuteReader();
        var run = r.Read() ? Read(r) : null;
        r.Close();
        return RecoverInterrupted(run);
    }

    public DemoSeedRunStatus? Current
    {
        get
        {
            EnsureSchema();
            using var c = database.OpenConnection();
            using var cmd = new NpgsqlCommand("""
                select run_id,status,percent,stage,current_item,total_items,message,
                       started_at_utc,updated_at_utc,completed_at_utc
                from studio_demo_seed_runs
                order by started_at_utc desc
                limit 1
                """, c);
            using var r = cmd.ExecuteReader();
            var run = r.Read() ? Read(r) : null;
            r.Close();
            return RecoverInterrupted(run);
        }
    }

    private DemoSeedRunStatus? RecoverInterrupted(DemoSeedRunStatus? run)
    {
        if (run?.Status != "Running") return run;
        lock (gate)
        {
            if (activeRunId == run.RunId && activeTask is { IsCompleted: false }) return run;
            // Another process may own the active recreation; only an idle database
            // permits declaring its persisted progress interrupted.
            using var idle = DemoMaintenance.TryEnterOperation(database);
            if (idle is null) return run;
            MarkInterrupted(run.RunId);
            return run with
            {
                Status = "Failed", Stage = "Interrupted",
                Message = "The previous server process ended before this demo load completed. Clear and recreate the dataset.",
                UpdatedAtUtc = DateTimeOffset.UtcNow, CompletedAtUtc = DateTimeOffset.UtcNow
            };
        }
    }

    private async Task Run(Guid id, string login, DateTimeOffset started, IDisposable reservation)
    {
        using var reserved = reservation;
        using var resetContext = DemoMaintenance.UseResetContext(database);
        bool cleared = false;
        try
        {
            using var maintenance = DemoMaintenance.EnterReset(database);
            using (var existingData = database.OpenConnection())
            {
                if (DemoJobScope.ContainsNonDemoJobs(existingData))
                {
                    Write(new DemoSeedRunStatus(id,"Running",10,"Demo bookings",0,0,
                        "Generating priced demo bookings alongside existing jobs.",started,DateTimeOffset.UtcNow));
                    using var transaction = existingData.BeginTransaction();
                    using (var mode = new Npgsql.NpgsqlCommand("select set_config('studio.demo_seed','true',true)",existingData,transaction))
                        mode.ExecuteNonQuery();
                    DemoFullStudioData.SeedBookingScenarios(existingData,transaction,login);
                    transaction.Commit();
                    var completed = DateTimeOffset.UtcNow;
                    reserved.Dispose();
                    resetContext.Dispose();
                    Write(new DemoSeedRunStatus(id,"Completed",100,"Complete",0,0,
                        "Demo booking scenarios and payment summaries are ready. Existing business data was preserved.",
                        started,completed,completed));
                    return;
                }
            }

            StudioFactoryReset.ValidateStorage(storage, configuration);
            DemoDataExpansion.PreparePhotos(progress => Write(new DemoSeedRunStatus(id,"Running",progress.Percent,progress.Stage,progress.Current,progress.Total,progress.Message,started,DateTimeOffset.UtcNow)));
            var mock = StudioAuthenticationProvider.ReadMockOptions(configuration.GetSection("MockAuthentication"),
                environment.EnvironmentName, "Aegis.Studio");
            bool mockEnabled = MockEnvironmentPolicy.IsPermitted(mock.Enabled, mock.EnvironmentName, mock.IsolationConfirmed);
            string provider = StudioAuthenticationProvider.Resolve(configuration, mockEnabled,
                configuration.GetValue<bool>("Authentication:Entra:Enabled"));
            DemoStaffAuthentication.EnsureSeedAccounts(mock, provider, accounts, login);

            Write(new DemoSeedRunStatus(id,"Running",0,"Resetting",0,0,
                "Removing Studio business records and files before rebuilding the full demo.",started,DateTimeOffset.UtcNow));
            await StudioFactoryReset.ExecuteAsync(database,storage,configuration,environment,null,CancellationToken.None);
            cleared = true;
            string result = DemoDataEndpoints.Seed(database, storage, login, progress =>
            {
                Write(new DemoSeedRunStatus(id, "Running", progress.Percent, progress.Stage,
                    progress.Current, progress.Total, progress.Message,
                    started, DateTimeOffset.UtcNow));
            });
            if (await DemoClientGalleries.Publish(database,storage,configuration,environment))
                result += " A synthetic client gallery is live on the configured Public Site.";
            DateTimeOffset now = DateTimeOffset.UtcNow;
            // Completed means the validated dataset is available to normal requests.
            reserved.Dispose();
            resetContext.Dispose();
            Write(new DemoSeedRunStatus(id, "Completed", 100, "Complete", 0, 0, result,
                started, now, now));
        }
        catch (Exception error)
        {
            logger.LogError(error, "Demo seed failed RunId={RunId}", id);
            string cleanup = "";
            if (cleared)
            {
                try
                {
                    await StudioFactoryReset.ExecuteAsync(database,storage,configuration,environment,null,CancellationToken.None);
                    cleanup = " Incomplete demo records and files were cleared.";
                }
                catch (Exception cleanupError)
                {
                    logger.LogError(cleanupError, "Incomplete demo storage cleanup failed RunId={RunId}", id);
                    ConnectedWorkflowDemo.Reset(database);
                    cleanup = " Incomplete business records were cleared; retry Clear to finish storage cleanup.";
                }
            }
            DateTimeOffset now = DateTimeOffset.UtcNow;
            var last = Get(id);
            var galleryFailure = GalleryProblems.IsReferenceFailure(error)
                ? GalleryProblems.ForReferenceFailure(error,configuration,"Studio could not complete the gallery handoff.")
                : null;
            var explanation = galleryFailure is null
                ? "Studio could not finish the demo rebuild. Ask a Studio administrator to check the failed stage using the run reference before starting another rebuild."
                : galleryFailure.Error + " " + galleryFailure.NextStep;
            Write(new DemoSeedRunStatus(id, "Failed", last?.Percent ?? 0, last?.Stage ?? "Failed", last?.Current ?? 0, last?.Total ?? 0,
                explanation + cleanup + " Reference " + id.ToString("D") + ".",
                started, now, now));
        }
        finally
        {
            lock (gate)
            {
                if (activeRunId == id)
                {
                    activeRunId = null;
                    activeTask = null;
                }
            }
        }
    }

    private DemoSeedRunStatus? ReadLatestRunning()
    {
        using var c = database.OpenConnection();
        using var cmd = new NpgsqlCommand("""
            select run_id,status,percent,stage,current_item,total_items,message,
                   started_at_utc,updated_at_utc,completed_at_utc
            from studio_demo_seed_runs
            where status='Running'
            order by started_at_utc desc
            limit 1
            """, c);
        using var r = cmd.ExecuteReader();
        return r.Read() ? Read(r) : null;
    }

    private void MarkInterrupted(Guid id)
    {
        using var c = database.OpenConnection();
        using var cmd = new NpgsqlCommand("""
            update studio_demo_seed_runs
            set status='Failed',stage='Interrupted',
                message='The previous server process ended before this demo load completed. Retry clears the incomplete dataset and recreates it.',
                updated_at_utc=now(),completed_at_utc=now()
            where run_id=$1 and status='Running'
            """, c);
        cmd.Parameters.AddWithValue(id);
        cmd.ExecuteNonQuery();
    }

    private void Write(DemoSeedRunStatus run)
    {
        EnsureSchema();
        using var c = database.OpenConnection();
        using var cmd = new NpgsqlCommand("""
            insert into studio_demo_seed_runs
              (run_id,status,percent,stage,current_item,total_items,message,started_at_utc,updated_at_utc,completed_at_utc)
            values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
            on conflict(run_id) do update set
              status=excluded.status,percent=excluded.percent,stage=excluded.stage,
              current_item=excluded.current_item,total_items=excluded.total_items,
              message=excluded.message,updated_at_utc=excluded.updated_at_utc,
              completed_at_utc=excluded.completed_at_utc
            """, c);
        object?[] values =
        [
            run.RunId, run.Status, run.Percent, run.Stage, run.Current, run.Total, run.Message,
            run.StartedAtUtc, run.UpdatedAtUtc, (object?)run.CompletedAtUtc ?? DBNull.Value
        ];
        foreach (object? value in values) cmd.Parameters.AddWithValue(value ?? DBNull.Value);
        cmd.ExecuteNonQuery();
    }

    private void EnsureSchema()
    {
        if (schemaReady) return;
        lock (gate)
        {
            if (schemaReady) return;
            using var c = database.OpenConnection();
            using var cmd = new NpgsqlCommand("""
                create table if not exists studio_demo_seed_runs(
                  run_id uuid primary key,
                  status text not null,
                  percent integer not null,
                  stage text not null,
                  current_item integer not null default 0,
                  total_items integer not null default 0,
                  message text not null,
                  started_at_utc timestamptz not null,
                  updated_at_utc timestamptz not null,
                  completed_at_utc timestamptz null
                );
                create index if not exists ix_studio_demo_seed_runs_started
                  on studio_demo_seed_runs(started_at_utc desc);
                """, c);
            cmd.ExecuteNonQuery();
            schemaReady = true;
        }
    }

    private static DemoSeedRunStatus Read(NpgsqlDataReader r) => new(
        r.GetGuid(0), r.GetString(1), r.GetInt32(2), r.GetString(3), r.GetInt32(4), r.GetInt32(5),
        r.GetString(6), r.GetFieldValue<DateTimeOffset>(7), r.GetFieldValue<DateTimeOffset>(8),
        r.IsDBNull(9) ? null : r.GetFieldValue<DateTimeOffset>(9));
}
