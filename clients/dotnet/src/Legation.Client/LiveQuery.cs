using System.Collections.ObjectModel;
using System.ComponentModel;
using System.Diagnostics.CodeAnalysis;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Legation.Client;

/// <summary>
/// A typed read over the engine's optimistic view that keeps <see cref="Items"/> current, like
/// <c>useQuery</c> in the Svelte bindings. Updates are posted to the synchronization context
/// it was created on (the UI thread in WinUI), and applied as moves, inserts and removes so
/// bound list controls keep their item state. Dispose it to stop tracking.
/// </summary>
public sealed class LiveQuery<T> : INotifyPropertyChanged, IDisposable
{
    private readonly SyncEngine _engine;
    private readonly string _collection;
    private readonly Func<T, bool>? _where;
    private readonly Comparison<T>? _orderBy;
    private readonly Func<T, string> _key;
    private readonly SynchronizationContext? _context;
    private readonly ObservableCollection<T> _items = [];

    internal LiveQuery(SyncEngine engine, string collection, Func<T, string> key, Func<T, bool>? where, Comparison<T>? orderBy)
    {
        _engine = engine;
        _collection = collection;
        _where = where;
        _orderBy = orderBy;
        _context = SynchronizationContext.Current;
        Items = new ReadOnlyObservableCollection<T>(_items);
        _key = key;
        Apply(Evaluate());
        engine.Changed += OnChanged;
    }

    /// <summary>The matching rows, in order. Bind a list control's items to it.</summary>
    public ReadOnlyObservableCollection<T> Items { get; }

    /// <summary>How many rows match.</summary>
    public int Count => _items.Count;

    /// <inheritdoc />
    public event PropertyChangedEventHandler? PropertyChanged;

    private List<T> Evaluate()
    {
        var rows = new List<T>();
        foreach (var (_, value) in _engine.Rows(_collection))
        {
            // Another client may have written a row this app's T cannot hold: leave it out,
            // rather than lose the whole list.
            if (!TryRead(value, out var row)) continue;
            if (_where is null || _where(row)) rows.Add(row);
        }
        if (_orderBy is not null) rows.Sort(_orderBy);
        return rows;
    }

    private static bool TryRead(JsonNode value, [MaybeNullWhen(false)] out T row)
    {
        try
        {
            row = Wire.FromNode<T>(value);
            return true;
        }
        catch (Exception error) when (error is JsonException or InvalidOperationException or FormatException or NotSupportedException or ProtocolException)
        {
            row = default;
            return false;
        }
    }

    private void OnChanged(object? sender, EventArgs e)
    {
        var next = Evaluate();
        if (_context is null) Apply(next);
        else _context.Post(_ => Apply(next), null);
    }

    /// <summary>Edits <see cref="Items"/> into <paramref name="next"/>, keeping rows whose key and value are unchanged.</summary>
    private void Apply(List<T> next)
    {
        var before = _items.Count;
        for (var i = 0; i < next.Count; i++)
        {
            var target = next[i];
            if (i < _items.Count && EqualityComparer<T>.Default.Equals(_items[i], target)) continue;
            var key = _key(target);
            var found = -1;
            for (var j = i; j < _items.Count; j++)
            {
                if (_key(_items[j]) == key) { found = j; break; }
            }
            if (found < 0)
            {
                _items.Insert(i, target);
                continue;
            }
            if (found != i) _items.Move(found, i);
            if (!EqualityComparer<T>.Default.Equals(_items[i], target)) _items[i] = target;
        }
        while (_items.Count > next.Count) _items.RemoveAt(_items.Count - 1);
        if (before != _items.Count) PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(Count)));
    }

    /// <inheritdoc />
    public void Dispose() => _engine.Changed -= OnChanged;
}
