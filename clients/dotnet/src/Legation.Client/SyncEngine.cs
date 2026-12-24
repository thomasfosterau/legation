using System.Text.Json.Nodes;
using System.Threading.Channels;

namespace Legation.Client;

/// <summary>Where the engine's connection to the server stands.</summary>
public enum SyncStatus
{
    /// <summary>Not started, or stopped.</summary>
    Idle,

    /// <summary>The last sync succeeded.</summary>
    Online,

    /// <summary>The last sync failed; writes keep journaling and retry later.</summary>
    Offline,

    /// <summary>The server refused this client's schema version; sync has stopped.</summary>
    UpdateNeeded,
}

/// <summary>How to build a <see cref="SyncEngine"/>.</summary>
public sealed class SyncEngineOptions
{
    /// <summary>The replica's id on the server: one per install, like a browser profile.</summary>
    public required string ClientGroupId { get; init; }

    /// <summary>The carrier to the sync server.</summary>
    public required ISyncTransport Transport { get; init; }

    /// <summary>Where the replica persists.</summary>
    public required IClientStore Store { get; init; }

    /// <summary>The mutators this client may journal.</summary>
    public required MutatorRegistry Mutators { get; init; }

    /// <summary>The client build's schema version, sent with every call when set.</summary>
    public string? SchemaVersion { get; init; }

    /// <summary>The fallback pull interval when no poke arrives. Pull alone keeps the replica correct.</summary>
    public TimeSpan PullInterval { get; init; } = TimeSpan.FromSeconds(30);

    /// <summary>The longest wait between retries while offline.</summary>
    public TimeSpan MaxBackoff { get; init; } = TimeSpan.FromSeconds(30);
}

/// <summary>
/// The client engine: a persisted replica of the subscribed rows, an optimistic view (the
/// confirmed rows with every pending mutation replayed on top), and a sync loop that pushes
/// the journal, pulls patches and rebases. A port of <c>ClientEngine</c>'s core loop.
/// </summary>
public sealed class SyncEngine : IAsyncDisposable
{
    private readonly SyncEngineOptions _options;
    private readonly object _gate = new();
    private readonly ReplicaState _state;
    private readonly List<Subset> _subscriptions = [];
    private readonly SemaphoreSlim _syncing = new(1, 1);
    private readonly Channel<bool> _wake = Channel.CreateBounded<bool>(new BoundedChannelOptions(1) { FullMode = BoundedChannelFullMode.DropWrite });
    private Dictionary<RowKey, JsonNode> _view = [];
    private long _pushedUpTo;
    private CancellationTokenSource? _running;
    private Task _loops = Task.CompletedTask;

    /// <summary>Opens the replica from the store and builds the optimistic view. Call <see cref="Start"/> to sync.</summary>
    public SyncEngine(SyncEngineOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        _options = options;
        _state = options.Store.Load();
        Rebuild();
    }

    /// <summary>This install's client id (the journal's owner).</summary>
    public string ClientId => _state.ClientId;

    /// <summary>The connection state; see <see cref="StatusChanged"/>.</summary>
    public SyncStatus Status { get; private set; } = SyncStatus.Idle;

    /// <summary>The last sync failure, or null after a success.</summary>
    public Exception? LastError { get; private set; }

    /// <summary>How many mutations await a pull's acknowledgement.</summary>
    public int PendingCount
    {
        get { lock (_gate) return _state.Journal.Count; }
    }

    /// <summary>Raised, on a background thread, after the optimistic view changes.</summary>
    public event EventHandler? Changed;

    /// <summary>Raised, on a background thread, when <see cref="Status"/> changes.</summary>
    public event EventHandler? StatusChanged;

    /// <summary>Raised, on a background thread, for each mutation the server rejected.</summary>
    public event EventHandler<RejectedMutation>? Rejected;

    // ─── Reads ─────────────────────────────────────────────────────────────

    /// <summary>A snapshot of one collection's rows in the optimistic view.</summary>
    public IReadOnlyList<KeyValuePair<string, JsonNode>> Rows(string collection)
    {
        lock (_gate)
            return _view.Where(row => row.Key.Collection == collection)
                .Select(row => KeyValuePair.Create(row.Key.Id, row.Value.DeepClone()))
                .ToList();
    }

    /// <summary>
    /// Pins <paramref name="subset"/> so pulls keep its rows in the replica, like
    /// <c>client.subscribe</c>. Dispose the result to drop the pin.
    /// </summary>
    public IDisposable Subscribe(Subset subset)
    {
        lock (_gate) _subscriptions.Add(subset);
        RequestSync();
        return new Unsubscriber(this, subset);
    }

    /// <summary>
    /// A live, typed query over the optimistic view; see <see cref="LiveQuery{T}"/>.
    /// <paramref name="key"/> names a row (its id), so updates keep list items stable.
    /// </summary>
    public LiveQuery<T> Query<T>(string collection, Func<T, string> key, Func<T, bool>? where = null, Comparison<T>? orderBy = null) =>
        new(this, collection, key, where, orderBy);

    // ─── Writes ────────────────────────────────────────────────────────────

    /// <summary>
    /// Journals a mutation, applies it to the view at once, and schedules a push. Answers the
    /// mutation's id. Throws when <paramref name="mutator"/> is not registered.
    /// </summary>
    public long Mutate(string mutator, JsonNode? args)
    {
        if (!_options.Mutators.Contains(mutator))
            throw new ArgumentException($"mutator {mutator} is not registered", nameof(mutator));
        long id;
        lock (_gate)
        {
            id = _state.LastMutationId + 1;
            var mutation = new Mutation(_state.ClientId, id, mutator, args?.DeepClone(), DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
            _options.Store.Append(mutation);
            _state.Journal.Add(mutation);
            _state.LastMutationId = id;
            Rebuild();
        }
        Changed?.Invoke(this, EventArgs.Empty);
        RequestSync();
        return id;
    }

    /// <summary>Journals a mutation whose args serialize from <typeparamref name="TArgs"/>.</summary>
    public long Mutate<TArgs>(string mutator, TArgs args) => Mutate(mutator, Wire.ToNode(args));

    // ─── Sync ──────────────────────────────────────────────────────────────

    /// <summary>Starts the sync loop and the poke listener. Idempotent.</summary>
    public void Start()
    {
        if (_running is not null) return;
        _running = new CancellationTokenSource();
        var token = _running.Token;
        _loops = Task.WhenAll(Task.Run(() => SyncLoopAsync(token), token), Task.Run(() => PokeLoopAsync(token), token));
        RequestSync();
    }

    /// <summary>Asks the loop to push and pull soon (coalesced).</summary>
    public void RequestSync() => _wake.Writer.TryWrite(true);

    /// <summary>
    /// One round: push the journal entries not yet pushed, then pull and rebase. Rounds never
    /// overlap. Throws the transport's exception on failure; the replica is left as it was.
    /// </summary>
    public async Task SyncAsync(CancellationToken cancellationToken = default)
    {
        await _syncing.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            await PushAsync(cancellationToken).ConfigureAwait(false);
            await PullAsync(cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _syncing.Release();
        }
    }

    private async Task PushAsync(CancellationToken cancellationToken)
    {
        List<Mutation> pending;
        lock (_gate) pending = _state.Journal.Where(m => m.ClientId == _state.ClientId && m.MutationId > _pushedUpTo).ToList();
        if (pending.Count == 0) return;
        // The server skips ids it has already applied, so re-pushing after a lost answer is safe.
        var response = await _options.Transport.PushAsync(
            new PushRequest(_options.ClientGroupId, pending, _options.SchemaVersion), cancellationToken).ConfigureAwait(false);
        if (response.LastMutationIds.TryGetValue(_state.ClientId, out var acked))
            _pushedUpTo = Math.Max(_pushedUpTo, acked);
        // Rejections are reported from the pull that follows, which repeats them, so a push
        // whose answer was lost still has its rejections reported once.
    }

    private async Task PullAsync(CancellationToken cancellationToken)
    {
        PullRequest request;
        lock (_gate) request = new PullRequest(_options.ClientGroupId, _state.Cookie, _subscriptions.Distinct().ToList(), _options.SchemaVersion);
        var response = await _options.Transport.PullAsync(request, cancellationToken).ConfigureAwait(false);

        List<RejectedMutation> rejected;
        lock (_gate)
        {
            var acked = response.LastMutationIds.TryGetValue(_state.ClientId, out var id) ? id : 0;
            rejected = (response.Rejected ?? [])
                .Where(r => _state.Journal.Exists(m => m.ClientId == r.ClientId && m.MutationId == r.MutationId))
                .ToList();
            _options.Store.CommitPull(response.Cookie, response.Patch, _state.ClientId, acked);
            Replica.ApplyPatch(_state.Rows, response.Patch);
            _state.Cookie = response.Cookie;
            _state.Journal.RemoveAll(m => m.ClientId == _state.ClientId && m.MutationId <= acked);
            _pushedUpTo = Math.Max(_pushedUpTo, acked);
            Rebuild();
        }
        foreach (var mutation in rejected) Rejected?.Invoke(this, mutation);
        Changed?.Invoke(this, EventArgs.Empty);
    }

    private async Task SyncLoopAsync(CancellationToken cancellationToken)
    {
        var backoff = TimeSpan.FromSeconds(1);
        while (!cancellationToken.IsCancellationRequested)
        {
            using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken))
            {
                timeout.CancelAfter(Status == SyncStatus.Offline ? backoff : _options.PullInterval);
                try
                {
                    await _wake.Reader.ReadAsync(timeout.Token).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
                {
                    // The interval elapsed: pull anyway.
                }
            }
            try
            {
                await SyncAsync(cancellationToken).ConfigureAwait(false);
                LastError = null;
                backoff = TimeSpan.FromSeconds(1);
                SetStatus(SyncStatus.Online);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                return;
            }
            catch (VersionNotSupportedException error)
            {
                LastError = error;
                SetStatus(SyncStatus.UpdateNeeded);
                return;
            }
            catch (SyncTransportException error)
            {
                LastError = error;
                if (!error.IsRetryable)
                {
                    // A permanent refusal (Unauthorized, Forbidden, Invalid, Internal):
                    // surface it as a typed failure and stop retrying.
                    SetStatus(SyncStatus.Offline);
                    return;
                }
                backoff = TimeSpan.FromTicks(Math.Min(backoff.Ticks * 2, _options.MaxBackoff.Ticks));
                SetStatus(SyncStatus.Offline);
            }
#pragma warning disable CA1031 // Whatever a transport, a store or a handler threw, a loop that ended would stop sync for good.
            catch (Exception error)
#pragma warning restore CA1031
            {
                LastError = error;
                backoff = TimeSpan.FromTicks(Math.Min(backoff.Ticks * 2, _options.MaxBackoff.Ticks));
                SetStatus(SyncStatus.Offline);
            }
        }
    }

    private async Task PokeLoopAsync(CancellationToken cancellationToken)
    {
        var backoff = TimeSpan.FromSeconds(1);
        while (!cancellationToken.IsCancellationRequested)
        {
            try
            {
                await foreach (var _ in _options.Transport.PokesAsync(_options.ClientGroupId, cancellationToken).ConfigureAwait(false))
                {
                    backoff = TimeSpan.FromSeconds(1);
                    RequestSync();
                }
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                return;
            }
#pragma warning disable CA1031 // As in the sync loop: any failure is one to reconnect after.
            catch (Exception)
#pragma warning restore CA1031
            {
                // The interval pull still runs; reconnect after a pause.
            }
            try
            {
                await Task.Delay(backoff, cancellationToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                return;
            }
            backoff = TimeSpan.FromTicks(Math.Min(backoff.Ticks * 2, _options.MaxBackoff.Ticks));
            // A reconnect may have missed pokes: pull to catch up.
            RequestSync();
        }
    }

    private void SetStatus(SyncStatus status)
    {
        if (Status == status) return;
        Status = status;
        StatusChanged?.Invoke(this, EventArgs.Empty);
    }

    // ─── Rebase ────────────────────────────────────────────────────────────

    /// <summary>The view: the confirmed rows, then every pending mutation replayed in order.</summary>
    private void Rebuild()
    {
        var view = new Dictionary<RowKey, JsonNode>(_state.Rows.Count);
        foreach (var (key, row) in _state.Rows)
            if (row.Value is not null) view[key] = row.Value;
        var writer = new ViewWriter(view);
        foreach (var mutation in _state.Journal)
        {
            if (!_options.Mutators.TryGet(mutation.Mutator, out var handler)) continue;
            try
            {
                handler(mutation.Args?.DeepClone(), writer);
            }
#pragma warning disable CA1031 // A handler that throws is skipped, as ClientEngine skips a failing optimistic handler.
            catch (Exception)
#pragma warning restore CA1031
            {
            }
        }
        _view = view;
    }

    private sealed class ViewWriter(Dictionary<RowKey, JsonNode> view) : IRowWriter
    {
        public JsonNode? Read(string collection, string id) =>
            view.TryGetValue(new RowKey(collection, id), out var value) ? value.DeepClone() : null;

        public void Put(string collection, string id, JsonNode value) =>
            view[new RowKey(collection, id)] = value.DeepClone();

        public void Delete(string collection, string id) => view.Remove(new RowKey(collection, id));
    }

    private sealed class Unsubscriber(SyncEngine engine, Subset subset) : IDisposable
    {
        private int _disposed;

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _disposed, 1) == 1) return;
            lock (engine._gate) engine._subscriptions.Remove(subset);
            engine.RequestSync();
        }
    }

    /// <summary>Stops the loops and disposes the store and transport. The replica stays on disk for the next start.</summary>
    public async ValueTask DisposeAsync()
    {
        if (_running is not null)
        {
            await _running.CancelAsync().ConfigureAwait(false);
            try
            {
                await _loops.ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
            }
            _running.Dispose();
            _running = null;
        }
        SetStatus(SyncStatus.Idle);
        _syncing.Dispose();
        (_options.Transport as IDisposable)?.Dispose();
        (_options.Store as IDisposable)?.Dispose();
    }
}
