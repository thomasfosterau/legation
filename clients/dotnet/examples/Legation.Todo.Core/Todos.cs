using Legation.Client;

namespace Legation.Examples;

/// <summary>A row of the <c>todos</c> collection, as examples/native-server defines it.</summary>
public sealed record Todo(string Id, string Title, bool Done, double CreatedAt);

/// <summary>The args of <c>todo/remove</c>.</summary>
public sealed record RemoveTodo(string Id);

/// <summary>
/// The todo domain's client half: the collection, its subscription and the optimistic
/// handlers of the server's <c>todo/set</c> and <c>todo/remove</c> mutators.
/// </summary>
public static class Todos
{
    /// <summary>The collection name on the wire.</summary>
    public const string Collection = "todos";

    /// <summary>Every todo: the one read this app pins.</summary>
    public static Subset All => Subset.All(Collection);

    /// <summary>The mutators, with handlers that mirror the server's.</summary>
    public static MutatorRegistry Mutators() =>
        new MutatorRegistry()
            .Add<Todo>("todo/set", (todo, rows) => rows.Put(Collection, todo.Id, Wire.ToNode(todo)!))
            .Add<RemoveTodo>("todo/remove", (args, rows) => rows.Delete(Collection, args.Id));

    /// <summary>Creates a todo, created now.</summary>
    public static long Add(this SyncEngine engine, string title)
    {
        ArgumentNullException.ThrowIfNull(engine);
        var todo = new Todo(Guid.NewGuid().ToString("N"), title, false, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        return engine.Mutate("todo/set", todo);
    }

    /// <summary>Flips a todo's <c>done</c>.</summary>
    public static long Toggle(this SyncEngine engine, Todo todo)
    {
        ArgumentNullException.ThrowIfNull(engine);
        ArgumentNullException.ThrowIfNull(todo);
        return engine.Mutate("todo/set", todo with { Done = !todo.Done });
    }

    /// <summary>Deletes a todo.</summary>
    public static long Remove(this SyncEngine engine, string id)
    {
        ArgumentNullException.ThrowIfNull(engine);
        return engine.Mutate("todo/remove", new RemoveTodo(id));
    }

    /// <summary>The live list, oldest first, optionally only the open or the done ones.</summary>
    public static LiveQuery<Todo> Query(this SyncEngine engine, bool? done = null)
    {
        ArgumentNullException.ThrowIfNull(engine);
        return engine.Query<Todo>(
            Collection,
            todo => todo.Id,
            done is { } wanted ? todo => todo.Done == wanted : null,
            (a, b) => a.CreatedAt != b.CreatedAt ? a.CreatedAt.CompareTo(b.CreatedAt) : string.CompareOrdinal(a.Id, b.Id));
    }

    /// <summary>
    /// The engine an app runs: a SQLite replica at <paramref name="databasePath"/>, synced with the
    /// server at <paramref name="origin"/>, pinning every todo. The client group id is kept in
    /// the store's directory so a restart resumes the same replica.
    /// </summary>
    public static SyncEngine Open(Uri origin, string databasePath)
    {
        var store = new SqliteClientStore(databasePath);
        var engine = new SyncEngine(new SyncEngineOptions
        {
            ClientGroupId = "dotnet-" + store.Load().ClientId,
            Transport = new RpcTransport(origin),
            Store = store,
            Mutators = Mutators(),
        });
        engine.Subscribe(All);
        return engine;
    }
}
