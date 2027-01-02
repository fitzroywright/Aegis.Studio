using Aegis.Studio.Web.Media;
using Aegis.Studio.Web.Persistence;
using Aegis.Studio.Web.Storage;
using Microsoft.AspNetCore.Http;
using Npgsql;
using Xunit;

namespace Aegis.Studio.Web.Tests;

public sealed class MediaInboxRetryTests
{
    [StudioPostgresFact]
    public async Task RetryingPhotoPreservesBatchAndBytesAndRejectsChangedContentOrActor()
    {
        var connection = Environment.GetEnvironmentVariable("STUDIO_TEST_POSTGRES")!;
        string schema = "studio_inbox_" + Guid.NewGuid().ToString("N");
        await using var admin = new NpgsqlConnection(connection);
        await admin.OpenAsync();
        await using (var create = new NpgsqlCommand($"CREATE SCHEMA {schema}", admin))
            await create.ExecuteNonQueryAsync();
        var root = Directory.CreateTempSubdirectory("studio-retry-");
        try
        {
            await using var source = NpgsqlDataSource.Create(new NpgsqlConnectionStringBuilder(connection)
                { SearchPath = schema }.ConnectionString);
            await using (var table = source.CreateCommand("create table studio_jobs(id uuid primary key);" + MediaInboxStore.Schema))
                await table.ExecuteNonQueryAsync();
            var storage = new NfsStorage(new(root.FullName, () => {}, TimeSpan.FromSeconds(10)));
            var store = new MediaInboxStore(new StudioDatabase(source), storage);
            var id = Guid.NewGuid();
            async Task<MediaInboxItem> Upload(string actor, byte last)
            {
                using var stream = new MemoryStream([1,2,last]);
                var file = new FormFile(stream, 0, stream.Length, "file", "retry.jpg")
                    { Headers = new HeaderDictionary(), ContentType = "image/jpeg" };
                return await store.StoreAsync(id, file, actor, default);
            }
            var first = await Upload("test", 3);
            var retry = await Upload("test", 3);
            Assert.Equal(first.BatchId, retry.BatchId);
            Assert.Equal(first.Sha256, retry.Sha256);
            Assert.Equal("test", retry.UploadedBy);
            Assert.Equal(retry, Assert.Single(store.List("test", false)));
            await Assert.ThrowsAsync<ArgumentException>(() => Upload("other", 3));
            await Assert.ThrowsAsync<ArgumentException>(() => Upload("test", 4));
            using var photo = await store.OpenReadAsync(id, "test", false, default);
            using var bytes = new MemoryStream();
            await photo.CopyToAsync(bytes);
            Assert.Equal(new byte[] {1,2,3}, bytes.ToArray());
        }
        finally
        {
            root.Delete(true);
            await using var drop = new NpgsqlCommand($"DROP SCHEMA {schema} CASCADE", admin);
            await drop.ExecuteNonQueryAsync();
        }
    }
}
