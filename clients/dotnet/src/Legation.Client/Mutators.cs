using System.Text.Json.Nodes;

namespace Legation.Client;

/// <summary>The rows a mutator's optimistic handler reads and writes.</summary>
public interface IRowWriter
{
    /// <summary>The row's current value in the view being built, or null when absent.</summary>
    JsonNode? Read(string collection, string id);

    /// <summary>Upserts a row.</summary>
    void Put(string collection, string id, JsonNode value);

    /// <summary>Removes a row; absent rows are ignored.</summary>
    void Delete(string collection, string id);
}

/// <summary>
/// A mutator's client-side handler. It re-runs on every rebase, over whatever the server has
/// confirmed since, so it must be deterministic and depend only on its args and the rows.
/// </summary>
public delegate void MutatorHandler(JsonNode? args, IRowWriter rows);

/// <summary>
/// The named mutators this client may journal, each with its optimistic handler. The names
/// and arg shapes must match the server's mutators; the server's handlers stay authoritative.
/// </summary>
public sealed class MutatorRegistry
{
    private readonly Dictionary<string, MutatorHandler> _handlers = [];

    /// <summary>Registers an untyped handler; throws on a duplicate name.</summary>
    public MutatorRegistry Add(string name, MutatorHandler handler)
    {
        if (!_handlers.TryAdd(name, handler))
            throw new ArgumentException($"mutator {name} is already registered", nameof(name));
        return this;
    }

    /// <summary>Registers a handler whose args deserialize to <typeparamref name="TArgs"/>.</summary>
    public MutatorRegistry Add<TArgs>(string name, Action<TArgs, IRowWriter> handler) =>
        Add(name, (args, rows) => handler(Wire.FromNode<TArgs>(args), rows));

    /// <summary>Whether <paramref name="name"/> is registered.</summary>
    public bool Contains(string name) => _handlers.ContainsKey(name);

    internal bool TryGet(string name, out MutatorHandler handler) =>
        _handlers.TryGetValue(name, out handler!);
}
