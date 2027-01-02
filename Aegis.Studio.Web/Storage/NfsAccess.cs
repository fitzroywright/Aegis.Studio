using Common.Storage;

namespace Aegis.Studio.Web.Storage;

// Hard NFS requests can outlive cancellation. Keep each slot occupied until
// the underlying operation actually stops. Never queue more blocked work.
internal sealed class NfsAccess(string root, Action check, TimeSpan timeout, int concurrency = 8)
{
    private readonly SemaphoreSlim slots = new(concurrency);
    internal string Root => root;

    internal static void Register(IServiceCollection services, IConfiguration configuration, StorageTargetOptions target)
    {
        const string prefix = "Storage:NetworkFolder:";
        string? source = configuration[prefix + "ExpectedNfsSource"];
        string? mount = configuration[prefix + "NfsMount"];
        if (source is null && mount is null)
        {
            services.AddCommonStorage(target);
            return;
        }

        if (target.Kind != StorageTargetKind.NetworkFolder || string.IsNullOrWhiteSpace(source) ||
            !Path.IsPathFullyQualified(mount ?? "") || mount == "/" || Path.GetFullPath(mount!) != mount ||
            mount.EndsWith('/') || target.RootPath is not string path || Path.GetFullPath(path) != path ||
            !path.StartsWith(mount + "/", StringComparison.Ordinal) || path.EndsWith('/') ||
            configuration["Storage:MediaArchivePath"] != Path.Combine(path, "media-archive"))
            throw new InvalidOperationException("Invalid NFS provider, export, mount or private media paths.");

        services.AddSingleton(new NfsAccess(path, () => CheckMount(path, mount, source), TimeSpan.FromSeconds(30)));
        services.AddCommonStorageProvider<NfsStorage>();
    }

    private static void CheckMount(string path, string mount, string source)
    {
        // A lookup triggers the automount. Never create a missing storage root.
        if (!OperatingSystem.IsLinux() || !Directory.Exists(path) ||
            !Matches(File.ReadLines("/proc/self/mountinfo"), mount, source))
            throw Unavailable();
        for (DirectoryInfo? dir = new(path); dir != null; dir = dir.Parent)
            if (!dir.Exists || dir.LinkTarget != null) throw Unavailable();
    }

    internal static bool Matches(IEnumerable<string> lines, string mount, string source)
    {
        bool found = false;
        foreach (string line in lines)
        {
            string[] fields = line.Split(' ');
            if (fields.Length < 10) return false;
            if (fields[4].StartsWith(mount + "/", StringComparison.Ordinal)) return false;
            if (fields[4] != mount) continue;
            int split = Array.IndexOf(fields, "-");
            if (split < 6 || split + 3 >= fields.Length) return false;
            if (fields[split + 1] == "autofs") continue;
            if (fields[3] != "/" || fields[split + 1] != "nfs4" || fields[split + 2] != source ||
                !new[] {"rw","nodev","nosuid","noexec"}.All(fields[5].Split(',').Contains) ||
                !new[] {"vers=4.1","hard","proto=tcp","sec=sys"}.All(fields[split+3].Split(',').Contains))
                return false;
            found = true;
        }
        return found;
    }

    private static StorageException Unavailable() =>
        new("STORAGE-NETWORK-UNAVAILABLE-001", "Media storage is temporarily unavailable.");

    internal async Task<T> Run<T>(Func<CancellationToken,Task<T>> work, CancellationToken token,
        TimeSpan? limit = null, bool openHandle = false)
    {
        token.ThrowIfCancellationRequested();
        if (!slots.Wait(0)) throw Unavailable();
        var cancel = CancellationTokenSource.CreateLinkedTokenSource(token);
        Task<T> task = Task.Run(async () =>
        {
            try
            {
                if (!openHandle) check();
                cancel.Token.ThrowIfCancellationRequested();
                return await work(cancel.Token).ConfigureAwait(false);
            }
            finally { slots.Release(); }
        });

        try
        {
            T value = await task.WaitAsync(limit ?? timeout, token).ConfigureAwait(false);
            cancel.Dispose();
            return value;
        }
        catch (Exception ex)
        {
            _ = FinishAsync();
            if (ex is TimeoutException or UnauthorizedAccessException || ex is IOException and not StorageException)
                throw Unavailable();
            throw;
        }

        async Task FinishAsync()
        {
            try { await cancel.CancelAsync().ConfigureAwait(false); }
            finally
            {
                try { if (await task.ConfigureAwait(false) is Stream stream) await stream.DisposeAsync(); }
                catch (Exception) { /* Original failure or expired caller. */ }
                finally { cancel.Dispose(); }
            }
        }
    }
}
