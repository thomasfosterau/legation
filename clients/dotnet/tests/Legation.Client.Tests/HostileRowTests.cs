using System.Net;
using System.Text;
using System.Text.Json.Nodes;

namespace Legation.Client.Tests;

/// <summary>Rows another user can write that <c>System.Text.Json</c> throws on.</summary>
public sealed class HostileRowTests
{
    private sealed class Answering(string value) : HttpMessageHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var call = JsonNode.Parse(await request.Content!.ReadAsStringAsync(cancellationToken))!;
            var line = $$$"""{"_tag":"Exit","requestId":"{{{call["id"]}}}","exit":{"value":{{{value}}},"_tag":"Success"}}""";
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(line + "\n", Encoding.UTF8) };
        }
    }

    private static async Task<PullResponse> Pull(string answer)
    {
        using var http = new HttpClient(new Answering(answer));
        using var transport = new RpcTransport(new Uri("http://localhost"), http);
        return await transport.PullAsync(new PullRequest("group", null, []), TestContext.Current.CancellationToken);
    }

    private static string Row(string title, string meta = "null") =>
        $$$"""{"cookie":"1","patch":[{"_tag":"Put","collection":"todos","id":"a","version":1,"value":{"title":"{{{title}}}","meta":{{{meta}}},"after":true}}],"lastMutationIds":{}}""";

    [Theory]
    [InlineData("""\ud800""", "\ufffd")]
    [InlineData("""x\uDC00\ud83d\ude00\ud83dy""", "x\ufffd\ud83d\ude00\ufffdy")]
    [InlineData("""\ud83d\n""", "\ufffd\n")]
    [InlineData("""\\ud800 \" \\""", "\\ud800 \" \\")]
    public async Task Half_a_surrogate_pair_reads_as_the_replacement_character(string escaped, string read)
    {
        var response = await Pull(Row(escaped));
        Assert.Equal(read, (string?)response.Patch[0].Value?["title"]);
        Assert.True((bool?)response.Patch[0].Value?["after"]);
    }

    [Fact]
    public async Task A_value_nested_too_deep_is_dropped_and_its_row_kept()
    {
        var kept = string.Concat(Enumerable.Repeat("[", 100)) + string.Concat(Enumerable.Repeat("]", 100));
        Assert.NotNull((await Pull(Row("kept", kept))).Patch[0].Value?["meta"]);

        var deep = string.Concat(Enumerable.Repeat("[\"]\\ud800\",", 50_000)) + "1" + new string(']', 50_000);
        var path = Path.Combine(Path.GetTempPath(), $"legation-{Guid.NewGuid():N}.db");
        try
        {
            var response = await Pull(Row("deep", deep));
            using (var store = new SqliteClientStore(path))
                store.CommitPull(response.Cookie, response.Patch, store.Load().ClientId, 0);
            // The row also reads back after a restart.
            using var reopened = new SqliteClientStore(path);
            var value = Assert.Single(reopened.Load().Rows).Value.Value;
            Assert.Equal("deep", (string?)value?["title"]);
            Assert.True((bool?)value?["after"]);
        }
        finally
        {
            Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
            File.Delete(path);
        }
    }

    [Fact]
    public void A_new_replica_is_readable_by_its_owner_only()
    {
        Assert.SkipWhen(OperatingSystem.IsWindows(), "Windows has no file mode");
        var directory = Directory.CreateTempSubdirectory("legation-");
        try
        {
            var path = Path.Combine(directory.FullName, "todo.db");
            using var store = new SqliteClientStore(path);
            store.Load();
            var files = directory.GetFiles();
            // The database, its write-ahead log and the log's index.
            Assert.Equal(3, files.Length);
#pragma warning disable CA1416 // Skipped on Windows above.
            Assert.All(files, file => Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, file.UnixFileMode));
#pragma warning restore CA1416
        }
        finally
        {
            Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
            directory.Delete(recursive: true);
        }
    }

    [Theory]
    [InlineData("""{"cookie":1,"patch":[]}""")]
    [InlineData("""{"cookie":"1","patch":[{"_tag":2}],"lastMutationIds":{}}""")]
    [InlineData("""{"cookie":""")]
    public async Task An_answer_it_cannot_read_is_a_retryable_failure(string answer)
    {
        var error = await Assert.ThrowsAsync<ProtocolException>(() => Pull(answer));
        Assert.True(error.IsRetryable);
    }
}
