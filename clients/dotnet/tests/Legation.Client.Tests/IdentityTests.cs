using System.Runtime.CompilerServices;
using Legation.Examples;

namespace Legation.Client.Tests;

/// <summary>A device two people use, one after the other.</summary>
public sealed class IdentityTests : IDisposable
{
    private readonly string _path = Path.Combine(Path.GetTempPath(), $"legation-{Guid.NewGuid():N}.db");

    public void Dispose()
    {
        Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
        File.Delete(_path);
    }

    private static SyncEngine Open(ISyncTransport server, IClientStore store, string? identity)
    {
        var engine = new SyncEngine(new SyncEngineOptions
        {
            ClientGroupId = "group",
            Transport = server,
            Store = store,
            Mutators = Todos.Mutators(),
            Identity = identity,
        });
        engine.Subscribe(Todos.All);
        return engine;
    }

    private static IEnumerable<string?> Titles(SyncEngine engine) =>
        engine.Rows(Todos.Collection).Select(r => (string?)r.Value["title"]).Order();

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task The_next_user_gets_neither_the_rows_nor_the_unsent_writes(bool sqlite)
    {
        var cancel = TestContext.Current.CancellationToken;
        using var file = sqlite ? new SqliteClientStore(_path) : null;
        IClientStore store = file ?? (IClientStore)new MemoryClientStore();
        var server = new FakeServer(Todos.Mutators());
        var alice = Open(server, store, "alice");
        alice.Add("synced");
        await alice.SyncAsync(cancel);
        server.Offline = true;
        alice.Add("unsent");
        alice.Add("unsent too");
        var alicesClient = alice.ClientId;

        var bob = Open(server, store, "bob");
        Assert.Empty(Titles(bob));
        Assert.Equal(0, bob.PendingCount);
        Assert.NotEqual(alicesClient, bob.ClientId);
        server.Offline = false;
        bob.Add("bob's");
        await bob.SyncAsync(cancel);
        Assert.Equal(["bob's", "synced"], Titles(bob));

        bob.Reset("alice");
        Assert.Equal(alicesClient, bob.ClientId);
        Assert.Equal(["unsent", "unsent too"], Titles(bob));
        bob.Add("after");
        await bob.SyncAsync(cancel);
        Assert.Equal(0, bob.PendingCount);
        Assert.Equal(["after", "bob's", "synced", "unsent", "unsent too"], Titles(bob));
    }

    [Fact]
    public async Task A_replica_from_before_identities_opens_and_is_nobodys()
    {
        var old = new SqliteClientStore(_path);
        var before = Open(new FakeServer(Todos.Mutators()) { Offline = true }, old, null);
        before.Add("whose?");
        await before.DisposeAsync();
        await using (var connection = new Microsoft.Data.Sqlite.SqliteConnection($"Data Source={_path}"))
        {
            // What the store was before it kept identities.
            await connection.OpenAsync(TestContext.Current.CancellationToken);
            await using var drop = connection.CreateCommand();
            drop.CommandText = "DROP TABLE held";
            await drop.ExecuteNonQueryAsync(TestContext.Current.CancellationToken);
        }

        using var store = new SqliteClientStore(_path);
        var unnamed = Open(new FakeServer(Todos.Mutators()), store, null);
        Assert.Equal(["whose?"], Titles(unnamed));
        Assert.Null(unnamed.Identity);
        Assert.Empty(Titles(Open(new FakeServer(Todos.Mutators()), store, "alice")));
        // Left alone when the app doesn't say who it is for.
        Assert.Equal("alice", Open(new FakeServer(Todos.Mutators()), store, null).Identity);
    }

    [Fact]
    public async Task A_pull_the_reset_overtakes_is_not_applied()
    {
        var slow = new SlowServer();
        var store = new MemoryClientStore();
        var engine = Open(slow, store, "alice");
        var round = engine.SyncAsync(TestContext.Current.CancellationToken);
        await slow.Pulling.Task.WaitAsync(TimeSpan.FromSeconds(5), TestContext.Current.CancellationToken);
        engine.Reset("bob", new FakeServer(Todos.Mutators()));
        slow.Answer.SetResult();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => round);
        Assert.Empty(Titles(engine));
        Assert.Null(store.Load().Cookie);
        Assert.Equal("bob", store.Load().Identity);
        Assert.Null(engine.LastError);
    }

    [Fact]
    public async Task The_loop_goes_on_as_the_next_user()
    {
        var refusing = new FakeServer(Todos.Mutators())
        {
            PullFailure = new SyncRejectedException("signed out", SyncRejectedReason.Unauthorized),
        };
        var engine = Open(refusing, new MemoryClientStore(), "alice");
        var refused = new TaskCompletionSource();
        var online = new TaskCompletionSource();
        engine.StatusChanged += (_, _) =>
        {
            if (engine.Status == SyncStatus.Offline) refused.TrySetResult();
            if (engine.Status == SyncStatus.Online) online.TrySetResult();
        };
        engine.Start();
        await refused.Task.WaitAsync(TimeSpan.FromSeconds(5), TestContext.Current.CancellationToken);
        engine.Reset("bob", new FakeServer(Todos.Mutators()));
        await online.Task.WaitAsync(TimeSpan.FromSeconds(5), TestContext.Current.CancellationToken);
        await engine.DisposeAsync();
    }

    /// <summary>Holds a pull's answer until told to give it, whether or not anyone still waits.</summary>
    private sealed class SlowServer : ISyncTransport
    {
        public TaskCompletionSource Pulling { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource Answer { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public Task<PushResponse> PushAsync(PushRequest request, CancellationToken cancellationToken) =>
            Task.FromResult(new PushResponse(new Dictionary<string, long>(), []));

        public async Task<PullResponse> PullAsync(PullRequest request, CancellationToken cancellationToken)
        {
            Pulling.TrySetResult();
            await Answer.Task;
            return new PullResponse("hers", [PatchOp.Put(Todos.Collection, "a", 1, Wire.ToNode(new Todo("a", "hers", false, 1)))],
                new Dictionary<string, long>(), []);
        }

        public async IAsyncEnumerable<Poke> PokesAsync(string clientGroupId, [EnumeratorCancellation] CancellationToken cancellationToken)
        {
            await Task.Delay(Timeout.Infinite, cancellationToken);
            yield break;
        }
    }
}
