using System.Text.Json.Nodes;
using Legation.Examples;

namespace Legation.Client.Tests;

public sealed class SyncEngineTests
{
    private static (SyncEngine Engine, FakeServer Server, IClientStore Store) World(IClientStore? store = null, FakeServer? server = null)
    {
        server ??= new FakeServer(Todos.Mutators());
        store ??= new MemoryClientStore();
        var engine = new SyncEngine(new SyncEngineOptions
        {
            ClientGroupId = "group",
            Transport = server,
            Store = store,
            Mutators = Todos.Mutators(),
        });
        engine.Subscribe(Todos.All);
        return (engine, server, store);
    }

    private static Todo Read(SyncEngine engine, string id) =>
        Wire.FromNode<Todo>(engine.Rows(Todos.Collection).Single(r => r.Key == id).Value);

    [Fact]
    public void A_mutation_shows_in_the_view_before_any_round_trip()
    {
        var (engine, server, _) = World();
        server.Offline = true;
        engine.Mutate("todo/set", new Todo("a", "write tests", false, 1));
        Assert.Equal("write tests", Read(engine, "a").Title);
        Assert.Equal(1, engine.PendingCount);
    }

    [Fact]
    public async Task A_sync_confirms_the_mutation_and_empties_the_journal()
    {
        var (engine, server, _) = World();
        engine.Mutate("todo/set", new Todo("a", "ship", false, 1));
        await engine.SyncAsync(TestContext.Current.CancellationToken);
        Assert.Equal(0, engine.PendingCount);
        Assert.Equal("ship", Read(engine, "a").Title);
        Assert.Equal(1, server.Pushes);
    }

    [Fact]
    public async Task Pending_mutations_rebase_over_a_concurrent_server_change()
    {
        var (engine, server, _) = World();
        server.Apply("todo/set", Wire.ToNode(new Todo("a", "theirs", false, 1)));
        await engine.SyncAsync(TestContext.Current.CancellationToken);

        server.Offline = true;
        engine.Toggle(Read(engine, "a"));
        server.Offline = false;
        server.Apply("todo/set", Wire.ToNode(new Todo("b", "another", false, 2)));
        // Pull only: the toggle is still pending, so it replays over the new server state.
        await engine.SyncAsync(TestContext.Current.CancellationToken);

        Assert.True(Read(engine, "a").Done);
        Assert.Equal(2, engine.Rows(Todos.Collection).Count);
    }

    [Fact]
    public async Task Offline_writes_survive_a_failed_sync_and_flush_in_order_later()
    {
        var (engine, server, _) = World();
        server.Offline = true;
        engine.Add("one");
        engine.Add("two");
        await Assert.ThrowsAsync<SyncTransportException>(() => engine.SyncAsync(TestContext.Current.CancellationToken));
        Assert.Equal(2, engine.PendingCount);

        server.Offline = false;
        await engine.SyncAsync(TestContext.Current.CancellationToken);
        Assert.Equal(0, engine.PendingCount);
        Assert.Equal(["one", "two"], engine.Rows(Todos.Collection).Select(r => (string?)r.Value["title"]).Order());
    }

    [Fact]
    public async Task A_rejected_mutation_is_reported_once_and_its_effect_dropped()
    {
        var (engine, server, _) = World();
        server.Refuse.Add("todo/set");
        var rejected = new List<RejectedMutation>();
        engine.Rejected += (_, r) => rejected.Add(r);
        var id = engine.Add("nope");
        Assert.Single(engine.Rows(Todos.Collection));

        await engine.SyncAsync(TestContext.Current.CancellationToken);
        await engine.SyncAsync(TestContext.Current.CancellationToken);

        Assert.Equal(id, Assert.Single(rejected).MutationId);
        Assert.Empty(engine.Rows(Todos.Collection));
        Assert.Equal(0, engine.PendingCount);
    }

    [Fact]
    public async Task A_replica_reopens_from_sqlite_with_its_rows_cookie_and_journal()
    {
        var path = Path.Combine(Path.GetTempPath(), $"legation-{Guid.NewGuid():N}.db");
        try
        {
            var server = new FakeServer(Todos.Mutators());
            var (first, _, _) = World(new SqliteClientStore(path), server);
            first.Add("synced");
            await first.SyncAsync(TestContext.Current.CancellationToken);
            server.Offline = true;
            first.Add("pending");
            var clientId = first.ClientId;
            await first.DisposeAsync();

            var (second, _, _) = World(new SqliteClientStore(path), server);
            Assert.Equal(clientId, second.ClientId);
            Assert.Equal(1, second.PendingCount);
            Assert.Equal(2, second.Rows(Todos.Collection).Count);

            server.Offline = false;
            second.Add("after restart");
            await second.SyncAsync(TestContext.Current.CancellationToken);
            Assert.Equal(0, second.PendingCount);
            Assert.Equal(3, second.Rows(Todos.Collection).Count);
            await second.DisposeAsync();
        }
        finally
        {
            Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
            File.Delete(path);
        }
    }

    [Fact]
    public void A_live_query_tracks_filter_and_order()
    {
        var (engine, _, _) = World();
        using var open = engine.Query(done: false);
        engine.Mutate("todo/set", new Todo("b", "second", false, 2));
        engine.Mutate("todo/set", new Todo("a", "first", false, 1));
        Assert.Equal(["a", "b"], open.Items.Select(t => t.Id));

        engine.Toggle(open.Items[0]);
        Assert.Equal(["b"], open.Items.Select(t => t.Id));
        Assert.Equal(1, open.Count);
    }

    [Fact]
    public void A_handler_that_throws_is_skipped_without_losing_later_mutations()
    {
        var mutators = Todos.Mutators().Add("boom", (_, _) => throw new InvalidOperationException());
        var engine = new SyncEngine(new SyncEngineOptions
        {
            ClientGroupId = "group",
            Transport = new FakeServer(mutators),
            Store = new MemoryClientStore(),
            Mutators = mutators,
        });
        engine.Mutate("boom", (JsonNode?)null);
        engine.Add("still here");
        Assert.Single(engine.Rows(Todos.Collection));
    }

    [Fact]
    public void A_live_query_leaves_out_a_row_its_type_cannot_hold()
    {
        var store = new MemoryClientStore();
        store.CommitPull("1", [
            PatchOp.Put(Todos.Collection, "a", 1, Wire.ToNode(new Todo("a", "fine", false, 1))),
            PatchOp.Put(Todos.Collection, "b", 1, new JsonObject { ["id"] = "b", ["title"] = new JsonObject() }),
        ], store.Load().ClientId, 0);
        var (engine, _, _) = World(store);
        using var open = engine.Query(done: false);
        engine.Mutate("todo/set", new Todo("c", "also fine", false, 3));
        Assert.Equal(["a", "c"], open.Items.Select(t => t.Id));
    }

    [Fact]
    public async Task The_sync_loop_outlives_a_failure_that_is_not_the_transports()
    {
        var (engine, server, _) = World();
        server.PullFailure = new InvalidOperationException("a row it could not read");
        server.Apply("todo/set", Wire.ToNode(new Todo("a", "after it", false, 1)));
        var failure = new TaskCompletionSource<Exception?>();
        var online = new TaskCompletionSource();
        engine.StatusChanged += (_, _) =>
        {
            if (engine.Status == SyncStatus.Offline) failure.TrySetResult(engine.LastError);
            if (engine.Status == SyncStatus.Online) online.TrySetResult();
        };
        engine.Start();
        Assert.IsType<InvalidOperationException>(await failure.Task.WaitAsync(TimeSpan.FromSeconds(5), TestContext.Current.CancellationToken));
        await online.Task.WaitAsync(TimeSpan.FromSeconds(10), TestContext.Current.CancellationToken);
        Assert.Equal("after it", Read(engine, "a").Title);
        await engine.DisposeAsync();
    }

    [Fact]
    public async Task The_sync_loop_pulls_and_reports_online()
    {
        var (engine, server, _) = World();
        server.Apply("todo/set", Wire.ToNode(new Todo("a", "from elsewhere", false, 1)));
        var online = new TaskCompletionSource();
        engine.StatusChanged += (_, _) => { if (engine.Status == SyncStatus.Online) online.TrySetResult(); };
        engine.Start();
        await online.Task.WaitAsync(TimeSpan.FromSeconds(5), TestContext.Current.CancellationToken);
        Assert.Single(engine.Rows(Todos.Collection));
        await engine.DisposeAsync();
        Assert.Equal(SyncStatus.Idle, engine.Status);
    }
}
