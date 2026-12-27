using System.Text.Json.Nodes;

namespace Legation.Client;

/// <summary>A row's address: its collection and its id within it.</summary>
public readonly record struct RowKey(string Collection, string Id);

/// <summary>A server-confirmed row: the version and value of the last patch that put it.</summary>
public sealed record StoredRow(JsonNode? Version, JsonNode? Value);

/// <summary>What a store holds: the confirmed replica, the pull cookie and the pending journal.</summary>
public sealed class ReplicaState
{
    /// <summary>The client id its user journals under: one per user of this install.</summary>
    public required string ClientId { get; init; }

    /// <summary>Whose replica this is; null when no one ever said (<see cref="IClientStore.Adopt"/>).</summary>
    public string? Identity { get; init; }

    /// <summary>The cookie of the last applied pull; null before the first.</summary>
    public string? Cookie { get; set; }

    /// <summary>The highest mutation id this client has journaled (0 before the first).</summary>
    public long LastMutationId { get; set; }

    /// <summary>The server-confirmed rows.</summary>
    public Dictionary<RowKey, StoredRow> Rows { get; } = [];

    /// <summary>Mutations not yet acknowledged by a pull, in id order.</summary>
    public List<Mutation> Journal { get; } = [];
}

/// <summary>
/// The durable half of the replica, like <c>ClientStore</c> in packages/effect. Each write is
/// atomic: a crash leaves either the old state or the new.
/// </summary>
public interface IClientStore
{
    /// <summary>Reads the whole replica, minting a client id on first use.</summary>
    ReplicaState Load();

    /// <summary>
    /// Hands the replica to <paramref name="identity"/> and answers what it now holds. When it was
    /// someone else's, or no one ever said whose, the rows and cookie are deleted, the journal is
    /// held back until its user returns, and <paramref name="identity"/> gets back what was held
    /// for them, or a client id of their own. Changes nothing when it is theirs already.
    /// </summary>
    ReplicaState Adopt(string identity);

    /// <summary>Journals a new mutation and records its id as the last one.</summary>
    void Append(Mutation mutation);

    /// <summary>
    /// Applies a pull: the patch to the confirmed rows, the new cookie, and drops every journal
    /// entry of <paramref name="clientId"/> at or below <paramref name="acknowledged"/>.
    /// </summary>
    void CommitPull(string cookie, IReadOnlyList<PatchOp> patch, string clientId, long acknowledged);
}

/// <summary>A store that forgets on exit: for tests and previews.</summary>
public sealed class MemoryClientStore : IClientStore
{
    private readonly Dictionary<string, ReplicaState> _held = [];
    private ReplicaState _state = new() { ClientId = Guid.NewGuid().ToString("N") };

    /// <inheritdoc />
    public ReplicaState Load()
    {
        var copy = new ReplicaState { ClientId = _state.ClientId, Identity = _state.Identity, Cookie = _state.Cookie, LastMutationId = _state.LastMutationId };
        foreach (var (key, row) in _state.Rows) copy.Rows[key] = row;
        copy.Journal.AddRange(_state.Journal);
        return copy;
    }

    /// <inheritdoc />
    public ReplicaState Adopt(string identity)
    {
        ArgumentNullException.ThrowIfNull(identity);
        if (_state.Identity == identity) return Load();
        if (_state.Journal.Count > 0) _held[_state.Identity ?? Replica.Unstamped] = _state;
        _held.Remove(identity, out var back);
        _state = new ReplicaState
        {
            ClientId = back?.ClientId ?? Guid.NewGuid().ToString("N"),
            Identity = identity,
            LastMutationId = back?.LastMutationId ?? 0,
        };
        if (back is not null) _state.Journal.AddRange(back.Journal);
        return Load();
    }

    /// <inheritdoc />
    public void Append(Mutation mutation)
    {
        ArgumentNullException.ThrowIfNull(mutation);
        _state.Journal.Add(mutation);
        _state.LastMutationId = mutation.MutationId;
    }

    /// <inheritdoc />
    public void CommitPull(string cookie, IReadOnlyList<PatchOp> patch, string clientId, long acknowledged)
    {
        Replica.ApplyPatch(_state.Rows, patch);
        _state.Cookie = cookie;
        _state.Journal.RemoveAll(m => m.ClientId == clientId && m.MutationId <= acknowledged);
    }
}

/// <summary>Pure replica operations shared by the stores and the engine.</summary>
public static class Replica
{
    /// <summary>Who the journal of a replica that names no one is held for: nobody.</summary>
    internal const string Unstamped = "@legation/unstamped";

    /// <summary>Applies patch ops in order: <c>Clear</c> empties, <c>Put</c> upserts, <c>Del</c> removes.</summary>
    public static void ApplyPatch(Dictionary<RowKey, StoredRow> rows, IReadOnlyList<PatchOp> patch)
    {
        ArgumentNullException.ThrowIfNull(rows);
        ArgumentNullException.ThrowIfNull(patch);
        foreach (var op in patch)
        {
            switch (op.Tag)
            {
                case "Clear":
                    rows.Clear();
                    break;
                case "Put":
                    rows[Key(op)] = new StoredRow(op.Version?.DeepClone(), op.Value?.DeepClone());
                    break;
                case "Del":
                    rows.Remove(Key(op));
                    break;
                default:
                    throw new ProtocolException($"unknown patch op {op.Tag}");
            }
        }
    }

    private static RowKey Key(PatchOp op) =>
        new(op.Collection ?? throw new ProtocolException($"{op.Tag} without a collection"),
            op.Id ?? throw new ProtocolException($"{op.Tag} without an id"));
}
