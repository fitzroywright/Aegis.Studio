using Aegis.Studio.Web.Production;
using Aegis.Studio.Web.Storage;
using Common.Storage;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Aegis.Studio.Web.Tests;

public sealed class NfsStorageTests : IDisposable
{
    private readonly string root = Directory.CreateTempSubdirectory("studio-test-").FullName;
    private const string Mount = "/mnt/test";
    private const string Source = "nas:/media";
    private const string Line = "32 28 0:44 / /mnt/test rw,nosuid,nodev,noexec - nfs4 nas:/media rw,vers=4.1,proto=tcp,hard,sec=sys";

    [Fact]
    public void MountMustBePrivateAndExact()
    {
        Assert.True(NfsAccess.Matches([Line, Line], Mount, Source));
        Assert.False(NfsAccess.Matches([], Mount, Source));
        Assert.False(NfsAccess.Matches([Line], Mount, "other:/media"));
        foreach (string value in new[]{"noexec","nosuid","nodev","vers=4.1","proto=tcp","hard","sec=sys","nfs4"})
            Assert.False(NfsAccess.Matches([Line.Replace(value, "other")], Mount, Source));
        Assert.False(NfsAccess.Matches([Line, Line.Replace(Mount, Mount + "/sub")], Mount, Source));
        Assert.False(NfsAccess.Matches([Line, Line.Replace("nfs4", "ext4")], Mount, Source));
    }

    [Fact]
    public async Task WrongFilesystemCannotCreateEvenAnEmptyRoot()
    {
        var path = Path.Combine(root, "missing");
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string,string?>
        {
            ["Storage:Provider"]="NetworkFolder", ["Storage:NetworkFolder:NfsMount"]=root,
            ["Storage:NetworkFolder:ExpectedNfsSource"]=Source, ["Storage:NetworkFolder:RootPath"]=path,
            ["Storage:MediaArchivePath"]=Path.Combine(path, "media-archive")
        }).Build();
        var services = new ServiceCollection();
        NfsAccess.Register(services, config, StorageTargetOptions.FromConfiguration(config));
        using var provider = services.BuildServiceProvider();
        var storage = provider.GetRequiredService<IFileStorage>();
        Assert.Same(storage, provider.GetRequiredService<IStorageLifecycle>());
        Assert.Same(storage, provider.GetRequiredService<IVersionedFileStorage>());
        Assert.Same(storage, provider.GetRequiredService<IStorageQuery>());
        Assert.Same(storage, provider.GetRequiredService<IStorageMaintenance>());
        Assert.Same(storage, provider.GetRequiredService<IStorageMetadataEditor>());
        Assert.False((await storage.CheckHealthAsync()).Available);
        await Assert.ThrowsAsync<StorageException>(() => storage.StoreAsync(Upload("x")));
        Assert.False(Directory.Exists(path));
        config["Storage:MediaArchivePath"] = root;
        Assert.Throws<InvalidOperationException>(() => NfsAccess.Register(services, config, StorageTargetOptions.FromConfiguration(config)));
    }

    [Fact]
    public async Task TimedOutWorkerRetainsSlotAndCannotStartLateWrite()
    {
        var blocked = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var gate = new NfsAccess(root, () => blocked.Task.GetAwaiter().GetResult(), TimeSpan.FromMilliseconds(150), 1);
        var storage = new NfsStorage(gate);
        try
        {
            var error = await Assert.ThrowsAsync<StorageException>(() => storage.StoreAsync(Upload("first")));
            Assert.Equal("STORAGE-NETWORK-UNAVAILABLE-001", error.Code);
            await Assert.ThrowsAsync<StorageException>(() => storage.StoreAsync(Upload("second")));
        }
        finally { blocked.TrySetResult(); }
        for (int i = 0; i < 100 && !(await storage.CheckHealthAsync()).Available; i++) await Task.Delay(10);
        Assert.True((await storage.CheckHealthAsync()).Available);
        Assert.Null(await storage.GetMetadataAsync("first"));
        Assert.Null(await storage.GetMetadataAsync("second"));
    }

    [Fact]
    public async Task NetworkRecoveryPreservesContentAndSeek()
    {
        bool offline = false;
        var storage = new NfsStorage(new(root, () => { if (offline) throw new IOException(); }, TimeSpan.FromSeconds(5)));
        string key = $"VersionStore/{Guid.NewGuid():N}/original.jpg";
        await storage.StoreAsync(Upload(key));
        offline = true;
        Assert.False((await storage.CheckHealthAsync()).Available);
        await Assert.ThrowsAsync<StorageException>(() => storage.DeleteAsync(key));
        offline = false;
        using var stream = await storage.OpenReadAsync(key);
        Assert.Equal(3, stream.Length);
        stream.Position = 1;
        using var result = new MemoryStream();
        await stream.CopyToAsync(result);
        Assert.Equal(new byte[]{2,3}, result.ToArray());
    }

    [Fact]
    public void RejectsCrossJobLinksAndTraversal()
    {
        Guid job = Guid.NewGuid();
        string path = MediaArchiveStore.Resolve(root, job, "edits", true);
        Assert.Equal(Path.Combine(root, job.ToString("N"), "edits"), path);
        foreach (string bad in new[]{"/outside","../other","x/../../y","x\\..\\y","C:/outside","."})
            Assert.Throws<InvalidOperationException>(() => MediaArchiveStore.Resolve(root, job, bad, true));
        if (!OperatingSystem.IsWindows())
        {
            Directory.CreateSymbolicLink(Path.GetDirectoryName(path)!, root);
            Assert.Throws<InvalidOperationException>(() => MediaArchiveStore.Resolve(root, job, "edits", true));
        }
    }

    [Fact]
    public void IncompleteCacheIsNeverPublished()
    {
        Assert.Throws<StorageException>(() => DeliveryCache.Materialize(root, "a.jpg", 3, () => new MemoryStream([1])));
        Assert.Throws<StorageException>(() => DeliveryCache.Materialize(root, "../a.jpg", 3, () => new MemoryStream()));
        Assert.Empty(Directory.GetFiles(root));
        var path = DeliveryCache.Materialize(root, "a.jpg", 3, () => new MemoryStream([1,2,3]));
        Assert.Equal(new byte[]{1,2,3}, File.ReadAllBytes(path));
    }

    private static StorageWriteRequest Upload(string key) => new(key, new MemoryStream([1,2,3]), "image/jpeg", "a.jpg", "test");
    public void Dispose() => Directory.Delete(root, true);
}
