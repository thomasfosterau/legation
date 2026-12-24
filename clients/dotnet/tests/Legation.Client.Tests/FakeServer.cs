using System.Runtime.CompilerServices;
using System.Text.Json.Nodes;
using Legation.Client;

namespace Legation.Client.Tests;

/// <summary>
/// An in-memory sync server with the protocol's semantics: in-order, exactly-once mutations
/// per client (gaps refused, repeats skipped), authoritative handlers, and pulls that answer
/// a full reset (Clear, then every row) whenever the cookie is stale.
/// </summary>
internal sealed class FakeServer(MutatorRegistry handlers) : ISyncTransport
{
    private readonly object _gate = new();
    private readonly Dictionary<RowKey, JsonNode> _rows = [];
    private readonly Dictionary<string, long> _lastMutationIds = [];
    private readonly List<RejectedMutation> _rejected = [];
    private int _version;

    /// <summary>When set, every call fails as an unreachable server would.</summary>
    public bool Offline { get; set; }

    /// <summary>When set, the next pull throws it.</summary>
    public Exception? PullFailure { get; set; }

    /// <summary>Mutators the server refuses permanently.</summary>
    public HashSet<string> Refuse { get; } = [];

    public int Pushes { get; private set; }

    /// <summary>Applies a mutation as another client would.</summary>
    public void Apply(string mutator, JsonNode? args)
    {
        lock (_gate)
        {
            Run(mutator, args);
            _version++;
        }
    }

    public Task<PushResponse> PushAsync(PushRequest request, CancellationToken cancellationToken)
    {
        if (Offline) throw new SyncTransportException("offline");
        lock (_gate)
        {
            Pushes++;
            foreach (var mutation in request.Mutations)
            {
                var last = _lastMutationIds.GetValueOrDefault(mutation.ClientId);
                if (mutation.MutationId <= last) continue;
                if (mutation.MutationId != last + 1) throw new SyncTransportException("gap");
                if (Refuse.Contains(mutation.Mutator))
                    _rejected.Add(new RejectedMutation(mutation.ClientId, mutation.MutationId, "refused"));
                else
                    Run(mutation.Mutator, mutation.Args);
                _lastMutationIds[mutation.ClientId] = mutation.MutationId;
                _version++;
            }
            return Task.FromResult(new PushResponse(new Dictionary<string, long>(_lastMutationIds), _rejected.ToList()));
        }
    }

    public Task<PullResponse> PullAsync(PullRequest request, CancellationToken cancellationToken)
    {
        if (PullFailure is { } failure)
        {
            PullFailure = null;
            throw failure;
        }
        if (Offline) throw new SyncTransportException("offline");
        lock (_gate)
        {
            var cookie = _version.ToString(System.Globalization.CultureInfo.InvariantCulture);
            var subscribed = request.Subscriptions.Select(s => s.Collection).ToHashSet();
            var patch = new List<PatchOp>();
            if (request.Cookie != cookie)
            {
                patch.Add(PatchOp.Clear);
                patch.AddRange(_rows.Where(r => subscribed.Contains(r.Key.Collection))
                    .Select(r => PatchOp.Put(r.Key.Collection, r.Key.Id, _version, r.Value.DeepClone())));
            }
            return Task.FromResult(new PullResponse(cookie, patch, new Dictionary<string, long>(_lastMutationIds), _rejected.ToList()));
        }
    }

    public async IAsyncEnumerable<Poke> PokesAsync(string clientGroupId, [EnumeratorCancellation] CancellationToken cancellationToken)
    {
        await Task.Delay(Timeout.Infinite, cancellationToken);
        yield break;
    }

    private void Run(string mutator, JsonNode? args)
    {
        var writer = new Writer(_rows);
        handlers.Run(mutator, args, writer);
    }

    private sealed class Writer(Dictionary<RowKey, JsonNode> rows) : IRowWriter
    {
        public JsonNode? Read(string collection, string id) => rows.GetValueOrDefault(new RowKey(collection, id))?.DeepClone();
        public void Put(string collection, string id, JsonNode value) => rows[new RowKey(collection, id)] = value.DeepClone();
        public void Delete(string collection, string id) => rows.Remove(new RowKey(collection, id));
    }
}

internal static class RegistryExtensions
{
    public static void Run(this MutatorRegistry registry, string mutator, JsonNode? args, IRowWriter writer)
    {
        if (!registry.TryGet(mutator, out var handler)) throw new InvalidOperationException(mutator);
        handler(args, writer);
    }
}
