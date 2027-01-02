using Common.Storage;

namespace Aegis.Studio.Web.Storage;

internal static class DeliveryCache
{
    internal static string Materialize(string root, string name, long size, Func<Stream> open)
    {
        if (string.IsNullOrWhiteSpace(name) || name is "." or ".." || name.IndexOfAny(['/', '\\', ':']) >= 0)
            throw new StorageException("STORAGE-INPUT-001", "Invalid attachment name.");
        string path = Path.Combine(root, name);
        bool Complete() => new FileInfo(path) is { Exists: true, LinkTarget: null } file && file.Length == size;
        if (Complete()) return path;
        string temp = Path.Combine(root, Guid.NewGuid().ToString("N") + ".uploading");
        try
        {
            using (Stream source = open())
            using (FileStream output = new(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                source.CopyTo(output);
                if (output.Length != size)
                    throw new StorageException("STORAGE-INTEGRITY-001", "Incomplete attachment.");
            }
            try { File.Move(temp, path); }
            catch (IOException) when (Complete()) { /* Another reader populated the cache. */ }
            return path;
        }
        finally { File.Delete(temp); }
    }
}
