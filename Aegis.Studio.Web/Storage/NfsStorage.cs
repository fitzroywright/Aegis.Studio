using Common.Storage;

namespace Aegis.Studio.Web.Storage;

internal sealed class NfsStorage(NfsAccess access) : IVersionedFileStorage,
    IStorageMaintenance, IStorageLifecycle, IStorageQuery, IStorageMetadataEditor
{
    private readonly NetworkFolderStorage inner = new(access.Root);

    public Task<StoredFile> StoreAsync(StorageWriteRequest request, CancellationToken token = default) =>
        access.Run(ct => inner.StoreAsync(request, ct), token);

    public Task<Stream> OpenReadAsync(string key, CancellationToken token = default) =>
        Open(ct => inner.OpenReadAsync(key, ct), token);

    public Task<Stream> OpenVersionAsync(string key, int version, CancellationToken token = default) =>
        Open(ct => inner.OpenVersionAsync(key, version, ct), token);

    private Task<Stream> Open(Func<CancellationToken, Task<Stream>> open, CancellationToken token) =>
        access.Run<Stream>(async ct =>
        {
            Stream source = await open(ct);
            try { return new NfsReadStream(source, source.Length, access); }
            catch { await source.DisposeAsync(); throw; }
        }, token);

    public Task<StoredFile?> GetMetadataAsync(string key, CancellationToken token = default) =>
        access.Run(ct => inner.GetMetadataAsync(key, ct), token);

    public Task<IReadOnlyList<StoredFile>> GetVersionsAsync(string key, CancellationToken token = default) =>
        access.Run(ct => inner.GetVersionsAsync(key, ct), token);

    public Task<IReadOnlyList<StoredFile>> ListAsync(StorageListRequest? request = null, CancellationToken token = default) =>
        access.Run(ct => inner.ListAsync(request, ct), token);

    public Task<StoredFile> UpdateMetadataAsync(string key, StorageMetadataUpdate update, CancellationToken token = default) =>
        access.Run(ct => inner.UpdateMetadataAsync(key, update, ct), token);

    public Task DeleteAsync(string key, CancellationToken token = default) =>
        access.Run(async ct => { await inner.DeleteAsync(key, ct); return true; }, token);

    public async Task<StorageHealth> CheckHealthAsync(CancellationToken token = default)
    {
        try { return await access.Run(inner.CheckHealthAsync, token, TimeSpan.FromSeconds(3)); }
        catch (StorageException) { return new(false, false, nameof(NfsStorage), access.Root, "Media storage unavailable."); }
    }

    public Task<StoredFile> RestoreVersionAsync(string key, int version, string by, CancellationToken token = default) =>
        access.Run(ct => inner.RestoreVersionAsync(key, version, by, ct), token);

    public Task<StorageMaintenanceResult> RunMaintenanceAsync(StorageMaintenanceOptions options, CancellationToken token = default) =>
        access.Run(ct => inner.RunMaintenanceAsync(options, ct), token);

    public Task<StoragePurgeResult> PurgeAsync(string key, CancellationToken token = default) =>
        access.Run(ct => inner.PurgeAsync(key, ct), token);
}

internal sealed class NfsReadStream(Stream source, long length, NfsAccess access) : Stream
{
    public override bool CanRead => source.CanRead;
    public override bool CanSeek => source.CanSeek;
    public override bool CanWrite => false;
    public override long Length => length;
    public override long Position { get => source.Position; set => Seek(value, SeekOrigin.Begin); }
    public override long Seek(long offset, SeekOrigin origin) =>
        access.Run(_ => Task.FromResult(source.Seek(offset, origin)), default, openHandle: true).GetAwaiter().GetResult();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    public override void Flush() { }
    protected override void Dispose(bool disposing)
    {
        if (disposing) source.Dispose();
        base.Dispose(disposing);
    }

    public override int Read(byte[] buffer, int offset, int count) =>
        ReadAsync(buffer.AsMemory(offset, count)).AsTask().GetAwaiter().GetResult();

    public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken token = default)
    {
        // A late kernel read must never touch the caller's recycled response buffer.
        byte[] chunk = new byte[Math.Min(buffer.Length, 65536)];
        int count = await access.Run(ct => source.ReadAsync(chunk.AsMemory(), ct).AsTask(), token, openHandle: true)
            .ConfigureAwait(false);
        if (count == 0 && buffer.Length > 0 && Position < length)
            throw new StorageException("STORAGE-INTEGRITY-001", "Incomplete media stream.");
        chunk.AsMemory(0, count).CopyTo(buffer);
        return count;
    }
}
