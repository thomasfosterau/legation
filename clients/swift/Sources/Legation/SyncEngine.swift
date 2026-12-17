import Foundation

/// What the sync loop is doing, for a status bar.
public struct SyncStatus: Sendable, Equatable {
  /// Mutations journaled but not yet confirmed by a pull.
  public var pending: Int = 0
  /// Whether the last push or pull reached the server.
  public var connected: Bool = false
  /// Whether the poke stream has delivered since it last (re)connected: live
  /// updates rather than polling. A quiet HTTP poke stream reads as not live
  /// until its first poke.
  public var live: Bool = false
  public var lastSyncedAt: Date?
  public var lastError: SyncError?
  /// The server refused this build's schema version: the app must update.
  public var updateNeeded: Bool = false
}

/// A mutation's settled outcome, reported once.
public enum MutationOutcome: Sendable, Equatable {
  case applied(mutationId: Int)
  case rejected(mutationId: Int, reason: String)
}

/// The client engine: one replica, its journal and its sync loop, the port
/// of `ClientEngine` with the browser's service-worker host collapsed into
/// one actor (an app is one process, so actor isolation is the single writer).
///
/// The model (ADR-0008): a mutation runs its optimistic body against the
/// local view and is journaled; push sends the journal; pull returns a CVR
/// patch to the confirmed rows plus the highest applied mutation id; the
/// view is then rebuilt as confirmed rows plus the still-pending mutations
/// replayed on top. That rebuild is the rebase.
public actor SyncEngine {
  public let clientGroupId: String
  public let clientId: String
  public nonisolated let schemaVersion: String?

  private let transport: any SyncTransport
  private let store: any ClientStore
  private let mutators: [String: AnyMutator]
  private let pollInterval: Duration

  private var snapshot: ReplicaSnapshot
  /// Confirmed rows plus the pending mutations replayed: what reads see.
  private var view: [String: [String: Row]] = [:]
  /// The highest id a push response acknowledged; not persisted, so a
  /// restart re-pushes the journal and the server skips what it applied.
  private var pushedUpTo = 0
  private var status = SyncStatus()

  private var observers: [UUID: AsyncStream<Void>.Continuation] = [:]
  private var statusObservers: [UUID: AsyncStream<SyncStatus>.Continuation] = [:]
  private var outcomeObservers: [UUID: AsyncStream<MutationOutcome>.Continuation] = [:]

  private var syncTail: Task<Void, Never>?
  private var loop: Task<Void, Never>?
  private var syncRequested = false
  private var draining = false

  /// Open a replica: load it from `store`, or start an empty one.
  public init(
    transport: any SyncTransport,
    store: any ClientStore,
    mutators: [AnyMutator],
    clientGroupId: String,
    clientId: String = UUID().uuidString,
    schemaVersion: String? = nil,
    pollInterval: Duration = .seconds(30)
  ) async throws {
    self.transport = transport
    self.store = store
    self.mutators = Dictionary(mutators.map { ($0.name, $0) }, uniquingKeysWith: { _, last in last })
    self.schemaVersion = schemaVersion
    self.pollInterval = pollInterval
    // A persisted replica keeps its client id: its mutation ids continue.
    let loaded = try await store.load().flatMap { $0.clientGroupId == clientGroupId ? $0 : nil }
    self.snapshot = loaded ?? ReplicaSnapshot(clientGroupId: clientGroupId, clientId: clientId)
    self.clientGroupId = clientGroupId
    self.clientId = snapshot.clientId
    self.view = Self.rebase(confirmed: snapshot.confirmed, pending: snapshot.pending, mutators: self.mutators)
    self.status.pending = snapshot.pending.count
  }

  // ─── Reads ─────────────────────────────────────────────────────────────────

  /// The rows a subset selects from the local view, now.
  public func query(_ subset: Subset) -> [Row] {
    subset.apply(to: view[subset.collection]?.values ?? [:].values)
  }

  /// The subset's rows now and after every change that alters them.
  public func observe(_ subset: Subset) -> AsyncStream<[Row]> {
    let changes = self.changes()
    let initial = query(subset)
    return AsyncStream { continuation in
      let task = Task {
        continuation.yield(initial)
        var last = initial
        for await _ in changes {
          let rows = self.query(subset)
          if rows != last {
            last = rows
            continuation.yield(rows)
          }
        }
        continuation.finish()
      }
      continuation.onTermination = { _ in task.cancel() }
    }
  }

  /// One element per local change: a mutation, a pull's patch, a rebase.
  public func changes() -> AsyncStream<Void> {
    let (stream, continuation) = AsyncStream.makeStream(of: Void.self, bufferingPolicy: .bufferingNewest(1))
    let id = UUID()
    observers[id] = continuation
    continuation.onTermination = { _ in Task { await self.removeObserver(id) } }
    return stream
  }

  /// The sync status now and on every change.
  public func statusUpdates() -> AsyncStream<SyncStatus> {
    let (stream, continuation) = AsyncStream.makeStream(of: SyncStatus.self, bufferingPolicy: .bufferingNewest(1))
    let id = UUID()
    statusObservers[id] = continuation
    continuation.yield(status)
    continuation.onTermination = { _ in Task { await self.removeStatusObserver(id) } }
    return stream
  }

  /// Each mutation's outcome as a pull settles it.
  public func outcomes() -> AsyncStream<MutationOutcome> {
    let (stream, continuation) = AsyncStream.makeStream(of: MutationOutcome.self)
    let id = UUID()
    outcomeObservers[id] = continuation
    continuation.onTermination = { _ in Task { await self.removeOutcomeObserver(id) } }
    return stream
  }

  public var currentStatus: SyncStatus { status }

  /// The unacknowledged journal, oldest first.
  public var pendingMutations: [Mutation] { snapshot.pending }

  // ─── Subscriptions ─────────────────────────────────────────────────────────

  /// Pin a subset so the server syncs its rows into the replica.
  public func subscribe(_ subset: Subset) async throws {
    guard !snapshot.subscriptions.contains(subset) else { return }
    snapshot.subscriptions.append(subset)
    try await store.save(snapshot)
    if loop != nil { requestSync() }
  }

  /// Unpin a subset; the next pull deletes the rows no other subset covers.
  public func unsubscribe(_ subset: Subset) async throws {
    snapshot.subscriptions.removeAll { $0 == subset }
    try await store.save(snapshot)
    if loop != nil { requestSync() }
  }

  // ─── Writes ────────────────────────────────────────────────────────────────

  /// Run a mutation: apply it optimistically, journal it durably, and ask
  /// the background loop, when started, to push. Answers its mutation id. Throws when the args don't
  /// encode or the optimistic body throws, in which case nothing is journaled.
  @discardableResult
  public func mutate<Args>(_ mutator: Mutator<Args>, _ args: Args) async throws -> Int {
    let encoded = try JSONCoding.encode(args)
    var tx = WriteTransaction(collections: view)
    try mutator.erased.apply(encoded, &tx)

    let mutation = Mutation(
      clientId: clientId, mutationId: snapshot.nextMutationId, mutator: mutator.name, args: encoded,
      createdAt: (Date().timeIntervalSince1970 * 1000).rounded())
    snapshot.nextMutationId += 1
    snapshot.pending.append(mutation)
    try await store.save(snapshot)
    view = tx.collections
    setStatus { $0.pending = self.snapshot.pending.count }
    notify()
    if loop != nil { requestSync() }
    return mutation.mutationId
  }

  // ─── Sync ──────────────────────────────────────────────────────────────────

  /// Push the journal, then pull and rebase. Serialized: a call waits for
  /// any sync in flight, so two never interleave their awaits.
  public func sync() async throws {
    let previous = syncTail
    let run = Task { () async throws -> Void in
      await previous?.value
      try await self.syncOnce()
    }
    syncTail = Task { _ = try? await run.value }
    try await run.value
  }

  private func syncOnce() async throws {
    do {
      // A refused push still pulls: the confirmed rows move on, and the
      // journal rebases over them until the push gets through.
      var pushError: Error?
      do { try await pushPending() } catch { pushError = error }
      try await pull()
      if let pushError { throw pushError }
      setStatus {
        $0.connected = true
        $0.lastError = nil
        $0.lastSyncedAt = Date()
      }
    } catch let error as SyncError {
      setStatus {
        $0.connected = false
        $0.lastError = error
        if case .versionNotSupported = error { $0.updateNeeded = true }
      }
      throw error
    }
  }

  private func pushPending() async throws {
    let unpushed = snapshot.pending.filter { $0.mutationId > pushedUpTo }
    guard !unpushed.isEmpty else { return }
    let response = try await transport.push(
      PushRequest(clientGroupId: clientGroupId, mutations: unpushed, schemaVersion: schemaVersion))
    pushedUpTo = max(pushedUpTo, response.lastMutationIds[clientId] ?? 0)
  }

  private func pull() async throws {
    let response = try await transport.pull(
      PullRequest(
        clientGroupId: clientGroupId, cookie: snapshot.cookie, subscriptions: snapshot.subscriptions,
        namedSubscriptions: nil, schemaVersion: schemaVersion))

    for op in response.patch {
      switch op {
      case .clear:
        snapshot.confirmed = [:]
      case .put(let collection, let id, let version, let value):
        snapshot.confirmed[collection, default: [:]][id] = Row(id: id, version: version, value: value)
      case .del(let collection, let id):
        snapshot.confirmed[collection]?[id] = nil
      }
    }
    snapshot.cookie = response.cookie

    // The pull's watermark acknowledges every pending id it covers; its
    // effects are in this patch, so the optimistic copy can drop now.
    let applied = response.lastMutationIds[clientId] ?? 0
    let rejected = Dictionary(
      (response.rejected ?? []).filter { $0.clientId == clientId }.map { ($0.mutationId, $0.reason) },
      uniquingKeysWith: { first, _ in first })
    let settled = snapshot.pending.filter { $0.mutationId <= applied }
    snapshot.pending.removeAll { $0.mutationId <= applied }
    pushedUpTo = max(pushedUpTo, applied)
    // A server that forgot this client (a fresh backend) answers a lower
    // watermark than our ids; keep counting from ours.
    snapshot.nextMutationId = max(snapshot.nextMutationId, applied + 1)

    try await store.save(snapshot)
    let rebuilt = Self.rebase(confirmed: snapshot.confirmed, pending: snapshot.pending, mutators: mutators)
    let changed = rebuilt != view
    view = rebuilt
    setStatus { $0.pending = self.snapshot.pending.count }
    if changed { notify() }
    for mutation in settled {
      let outcome: MutationOutcome =
        rejected[mutation.mutationId].map { .rejected(mutationId: mutation.mutationId, reason: $0) }
        ?? .applied(mutationId: mutation.mutationId)
      for observer in outcomeObservers.values { observer.yield(outcome) }
    }
  }

  /// Confirmed rows with the pending mutations replayed in journal order. A
  /// mutation whose mutator is unknown or whose body throws is skipped: the
  /// server's verdict arrives with the pull that acknowledges it.
  static func rebase(
    confirmed: [String: [String: Row]], pending: [Mutation], mutators: [String: AnyMutator]
  ) -> [String: [String: Row]] {
    var tx = WriteTransaction(collections: confirmed)
    for mutation in pending {
      guard let mutator = mutators[mutation.mutator] else { continue }
      var attempt = tx
      if (try? mutator.apply(mutation.args, &attempt)) != nil { tx = attempt }
    }
    return tx.collections
  }

  // ─── The background loop ───────────────────────────────────────────────────

  /// Start syncing in the background: an initial sync, pokes over the
  /// WebSocket, a poll every `pollInterval` as the fallback, and a sync after
  /// every mutation. Idempotent.
  public func start() {
    guard loop == nil else { return }
    requestSync()
    let transport = self.transport
    let group = clientGroupId
    let interval = pollInterval
    loop = Task {
      await withTaskGroup(of: Void.self) { tasks in
        tasks.addTask { await self.listenForPokes(transport: transport, clientGroupId: group) }
        tasks.addTask {
          while !Task.isCancelled {
            try? await Task.sleep(for: interval)
            await self.requestSync()
          }
        }
      }
    }
  }

  /// Stop the background loop. Reads and writes keep working offline.
  public func stop() {
    loop?.cancel()
    loop = nil
    setStatus { $0.live = false }
  }

  private func listenForPokes(transport: any SyncTransport, clientGroupId: String) async {
    var backoff: Duration = .seconds(1)
    while !Task.isCancelled {
      do {
        for try await _ in transport.pokes(clientGroupId: clientGroupId) {
          setStatus { $0.live = true }
          backoff = .seconds(1)
          requestSync()
        }
      } catch {
        // Fall through to reconnect; polling covers the gap.
      }
      setStatus { $0.live = false }
      try? await Task.sleep(for: backoff)
      backoff = min(backoff * 2, .seconds(30))
    }
  }

  /// Ask for a sync soon; requests made while one runs coalesce into one more.
  public func requestSync() {
    syncRequested = true
    guard !draining else { return }
    draining = true
    Task { await self.drain() }
  }

  private func drain() async {
    var backoff: Duration = .seconds(1)
    while syncRequested {
      syncRequested = false
      do {
        try await sync()
        backoff = .seconds(1)
      } catch let error as SyncError where !error.isRetryable {
        // No retry can succeed: the app must update, or act on the refusal
        // (``SyncStatus/lastError``); the next requested sync tries again.
        break
      } catch {
        // Retry with backoff while there is work the server hasn't seen.
        if loop != nil || !snapshot.pending.isEmpty {
          try? await Task.sleep(for: backoff)
          backoff = min(backoff * 2, .seconds(30))
          syncRequested = loop != nil || syncRequested
        }
      }
    }
    draining = false
  }

  // ─── Plumbing ──────────────────────────────────────────────────────────────

  private func notify() {
    for observer in observers.values { observer.yield() }
  }

  private func setStatus(_ update: (inout SyncStatus) -> Void) {
    var next = status
    update(&next)
    guard next != status else { return }
    status = next
    for observer in statusObservers.values { observer.yield(next) }
  }

  private func removeObserver(_ id: UUID) { observers[id] = nil }
  private func removeStatusObserver(_ id: UUID) { statusObservers[id] = nil }
  private func removeOutcomeObserver(_ id: UUID) { outcomeObservers[id] = nil }
}
