// A terminal twin of the WinUI app: the same engine and domain, so the sync path can be
// exercised anywhere .NET runs. LEGATION_ORIGIN and LEGATION_DB pick the server and replica.
using Legation.Client;
using Legation.Examples;

var origin = new Uri(Environment.GetEnvironmentVariable("LEGATION_ORIGIN") ?? "http://localhost:8787");
var database = Environment.GetEnvironmentVariable("LEGATION_DB") ?? "todo.db";
var command = args.FirstOrDefault() ?? "list";

await using var engine = Todos.Open(origin, database);
engine.Rejected += (_, rejected) => Console.Error.WriteLine($"rejected #{rejected.MutationId}: {Printable(rejected.Reason)}");

if (command == "watch")
{
    using var todos = engine.Query();
    ((System.Collections.Specialized.INotifyCollectionChanged)todos.Items).CollectionChanged += (_, _) => Print(todos.Items, engine);
    engine.StatusChanged += (_, _) => Console.WriteLine($"[{engine.Status}] {Printable(engine.LastError?.Message)}");
    engine.Start();
    Console.WriteLine("Watching; press Ctrl+C to stop.");
    var stop = new TaskCompletionSource();
    Console.CancelKeyPress += (_, e) => { e.Cancel = true; stop.TrySetResult(); };
    await stop.Task;
    return 0;
}

await TrySync(engine);
using (var todos = engine.Query())
{
    Todo Find(string prefix) =>
        todos.Items.SingleOrDefault(t => t.Id.StartsWith(prefix, StringComparison.Ordinal))
        ?? throw new ArgumentException($"no single todo starts with {prefix}");

    switch (command)
    {
        case "list":
            break;
        case "add":
            engine.Add(string.Join(' ', args.Skip(1)));
            break;
        case "toggle":
            engine.Toggle(Find(args[1]));
            break;
        case "rm":
            engine.Remove(Find(args[1]).Id);
            break;
        default:
            Console.Error.WriteLine("usage: legation-todo [list | add <title> | toggle <id> | rm <id> | watch]");
            return 2;
    }
    await TrySync(engine);
    Print(todos.Items, engine);
}
return 0;

static async Task TrySync(SyncEngine engine)
{
    try
    {
        await engine.SyncAsync();
    }
    catch (SyncTransportException error)
    {
        Console.Error.WriteLine($"offline ({Printable(error.Message)}); showing the local replica");
    }
}

// Anyone who can write a todo chooses its text, and a terminal obeys escape sequences.
static string Printable(string? text) =>
    string.Concat((text ?? "").Select(c => char.IsControl(c) ? '\uFFFD' : c));

static string ShortId(Todo todo) => Printable(todo.Id[..Math.Min(8, todo.Id.Length)]).PadRight(8);

static void Print(IEnumerable<Todo> todos, SyncEngine engine)
{
    foreach (var todo in todos)
        Console.WriteLine($"{(todo.Done ? "[x]" : "[ ]")} {ShortId(todo)}  {Printable(todo.Title)}");
    Console.WriteLine($"-- {engine.PendingCount} pending");
}
