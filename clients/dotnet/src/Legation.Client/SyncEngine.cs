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

    /// <summary>
    /// Whose replica this is to be: a hash of the signed-in user's id, never the id itself, and a
    /// constant of the app's while no one is signed in. A replica that is someone else's is
    /// <see cref="SyncEngine.Reset"/> first. Null leaves the replica as it was found.
    /// </summary>
    public string? Identity { get; init; }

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
    private readonly List<Subset> _subscriptions = [];
    private readonly List<Session> _sessions = [];
    private ReplicaState _state;
    private Session _session;
    private Dictionary<RowKey, JsonNode> _view = [];
    private long _pushedUpTo;
    private CancellationTokenSource? _running;
    private Task _loops = Task.CompletedTask;

    /// <summary>Opens the replica from the store and builds the optimistic view. Call <see cref="Start"/> to sync.</summary>
    public SyncEngine(SyncEngineOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        _options = options;
        _state = options.Identity is { } identity ? options.Store.Adopt(identity) : options.Store.Load();
        _session = NewSession(options.Transport);
        Rebuild();
    }

    /// <summary>The client id mutations are journaled under: another one after a <see cref="Reset"/>.</summary>
    public string ClientId
    {
        get { lock (_gate) return _state.ClientId; }
    }

    /// <summary>The fingerprint the replica is stamped with, if any.</summary>
    public string? Identity
    {
        get { lock (_gate) return _state.Identity; }
    }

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

    // ─── Identity ──────────────────────────────────────────────────────────

    /// <summary>
    /// Hands the replica to <paramref name="identity"/>, on every sign-in and sign-out. The last
    /// user's rows and cookie are deleted, and their unsent mutations are held back until they
    /// return; <paramref name="identity"/> starts under a client id of its own. Pass the
    /// <paramref name="transport"/> that carries the new user's credentials, unless the one in use
    /// reads them for each request. What is subscribed stays so, and is pulled again. Does nothing
    /// to a replica that is <paramref name="identity"/>'s already.
    /// </summary>
    /// <remarks>A round under way is given up: its <see cref="SyncAsync"/> throws an
    /// <see cref="OperationCanceledException"/>. When the store throws, the replica is still the last user's.</remarks>
    public void Reset(string identity, ISyncTransport? transport = null)
    {
        ArgumentNullException.ThrowIfNull(identity);
        Session last;
        bool wasIdle;
        lock (_gate)
        {
            if (_state.Identity == identity && transport is null) return;
            _state = _options.Store.Adopt(identity);
            _pushedUpTo = 0;
            Rebuild();
            last = _session;
            _session = NewSession(transport ?? last.Transport);
            wasIdle = Status == SyncStatus.Idle;
            Status = SyncStatus.Idle;
            LastError = null;
            if (_running is not null) RunLoops(_running.Token);
        }
        last.Ended.Cancel();
        if (!wasIdle) StatusChanged?.Invoke(this, EventArgs.Empty);
        Changed?.Invoke(this, EventArgs.Empty);
        RequestSync();
    }

    /// <summary>What one user's requests share. A reset starts another, and nothing of this one is applied after.</summary>
    private sealed class Session(ISyncTransport transport)
    {
        public ISyncTransport Transport { get; } = transport;
        public CancellationTokenSource Ended { get; } = new();
        public SemaphoreSlim Rounds { get; } = new(1, 1);
        public Channel<bool> Wake { get; } = Channel.CreateBounded<bool>(new BoundedChannelOptions(1) { FullMode = BoundedChannelFullMode.DropWrite });
    }

    private Session NewSession(ISyncTransport transport)
    {
        var session = new Session(transport);
        _sessions.Add(session);
        return session;
    }

    private Session Current
    {
        get { lock (_gate) return _session; }
    }

    /// <summary>Throws when a reset has ended <paramref name="session"/>. Call it holding the gate.</summary>
    private void CheckCurrent(Session session)
    {
        if (!ReferenceEquals(session, _session)) throw new OperationCanceledException("the replica changed hands", session.Ended.Token);
    }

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
        lock (_gate)
        {
            if (_running is not null) return;
            _running = new CancellationTokenSource();
            RunLoops(_running.Token);
        }
        RequestSync();
    }

    /// <summary>Runs the current session's loops, until it ends or <paramref name="stopped"/>. Call it holding the gate.</summary>
    private void RunLoops(CancellationToken stopped)
    {
        var session = _session;
        _loops = Task.WhenAll(_loops, Task.Run(async () =>
        {
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(stopped, session.Ended.Token);
            await Task.WhenAll(SyncLoopAsync(session, linked.Token), PokeLoopAsync(session, linked.Token)).ConfigureAwait(false);
        }, CancellationToken.None));
    }

    /// <summary>Asks the loop to push and pull soon (coalesced).</summary>
    public void RequestSync() => Current.Wake.Writer.TryWrite(true);

    /// <summary>
    /// One round: push the journal entries not yet pushed, then pull and rebase. Rounds never
    /// overlap. Throws the transport's exception on failure; the replica is left as it was.
    /// </summary>
    public Task SyncAsync(CancellationToken cancellationToken = default) => SyncAsync(Current, cancellationToken);

    private async Task SyncAsync(Session session, CancellationToken cancellationToken)
    {
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, session.Ended.Token);
        await session.Rounds.WaitAsync(linked.Token).ConfigureAwait(false);
        try
        {
            await PushAsync(session, linked.Token).ConfigureAwait(false);
            await PullAsync(session, linked.Token).ConfigureAwait(false);
        }
        finally
        {
            session.Rounds.Release();
        }
    }

    private async Task PushAsync(Session session, CancellationToken cancellationToken)
    {
        List<Mutation> pending;
        lock (_gate)
        {
            CheckCurrent(session);
            pending = _state.Journal.Where(m => m.ClientId == _state.ClientId && m.MutationId > _pushedUpTo).ToList();
        }
        if (pending.Count == 0) return;
        // The server skips ids it has already applied, so re-pushing after a lost answer is safe.
        var response = await session.Transport.PushAsync(
            new PushRequest(_options.ClientGroupId, pending, _options.SchemaVersion), cancellationToken).ConfigureAwait(false);
        lock (_gate)
        {
            CheckCurrent(session);
            if (response.LastMutationIds.TryGetValue(_state.ClientId, out var acked))
                _pushedUpTo = Math.Max(_pushedUpTo, acked);
        }
        // Rejections are reported from the pull that follows, which repeats them, so a push
        // whose answer was lost still has its rejections reported once.
    }

    private async Task PullAsync(Session session, CancellationToken cancellationToken)
    {
        PullRequest request;
        lock (_gate)
        {
            CheckCurrent(session);
            request = new PullRequest(_options.ClientGroupId, _state.Cookie, _subscriptions.Distinct().ToList(), _options.SchemaVersion);
        }
        var response = await session.Transport.PullAsync(request, cancellationToken).ConfigureAwait(false);

        List<RejectedMutation> rejected;
        lock (_gate)
        {
            CheckCurrent(session);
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

    private async Task SyncLoopAsync(Session session, CancellationToken cancellationToken)
    {
        var backoff = TimeSpan.FromSeconds(1);
        while (!cancellationToken.IsCancellationRequested)
        {
            using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken))
            {
                timeout.CancelAfter(Status == SyncStatus.Offline ? backoff : _options.PullInterval);
                try
                {
                    await session.Wake.Reader.ReadAsync(timeout.Token).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
                {
                    // The interval elapsed: pull anyway.
                }
            }
            try
            {
                await SyncAsync(session, cancellationToken).ConfigureAwait(false);
                backoff = TimeSpan.FromSeconds(1);
                Report(session, SyncStatus.Online, null);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                return;
            }
            catch (VersionNotSupportedException error)
            {
                Report(session, SyncStatus.UpdateNeeded, error);
                return;
            }
            catch (SyncTransportException error)
            {
                Report(session, SyncStatus.Offline, error);
                // A permanent refusal (Unauthorized, Forbidden, Invalid, Internal) is a typed
                // failure and stops the loop. A reset starts another.
                if (!error.IsRetryable) return;
                backoff = TimeSpan.FromTicks(Math.Min(backoff.Ticks * 2, _options.MaxBackoff.Ticks));
            }
#pragma warning disable CA1031 // Whatever a transport, a store or a handler threw, a loop that ended would stop sync for good.
            catch (Exception error)
#pragma warning restore CA1031
            {
                backoff = TimeSpan.FromTicks(Math.Min(backoff.Ticks * 2, _options.MaxBackoff.Ticks));
                Report(session, SyncStatus.Offline, error);
            }
        }
    }

    private async Task PokeLoopAsync(Session session, CancellationToken cancellationToken)
    {
        var backoff = TimeSpan.FromSeconds(1);
        while (!cancellationToken.IsCancellationRequested)
        {
            try
            {
                await foreach (var _ in session.Transport.PokesAsync(_options.ClientGroupId, cancellationToken).ConfigureAwait(false))
                {
                    backoff = TimeSpan.FromSeconds(1);
                    session.Wake.Writer.TryWrite(true);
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
            session.Wake.Writer.TryWrite(true);
        }
    }

    /// <summary>Records how <paramref name="session"/>'s last round went, unless a reset has ended it.</summary>
    private void Report(Session session, SyncStatus status, Exception? error)
    {
        lock (_gate)
        {
            if (!ReferenceEquals(session, _session)) return;
            LastError = error;
            if (Status == status) return;
            Status = status;
        }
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
        Report(_session, SyncStatus.Idle, LastError);
        foreach (var session in _sessions)
        {
            session.Ended.Dispose();
            session.Rounds.Dispose();
            (session.Transport as IDisposable)?.Dispose();
        }
        (_options.Store as IDisposable)?.Dispose();
    }
}
