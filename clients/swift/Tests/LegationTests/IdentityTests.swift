import Foundation
import Testing

@testable import Legation

// A device two people use, one after the other.
@Suite struct IdentityTests {
  private func open(_ server: any SyncTransport, _ store: any ClientStore, _ identity: String?) async throws -> SyncEngine {
    let engine = try await SyncEngine(
      transport: server, store: store, mutators: [setTodo.erased], clientGroupId: "g", identity: identity)
    try await engine.subscribe(allTodos)
    return engine
  }

  private func todo(_ id: String) -> Todo { Todo(id: id, title: id, done: false, createdAt: 1) }

  @Test func theNextUserGetsNeitherTheRowsNorTheUnsentWrites() async throws {
    let server = FakeServer()
    let store = MemoryClientStore()
    let alice = try await open(server, store, "alice")
    try await alice.mutate(setTodo, todo("synced"))
    try await alice.sync()
    await server.setOffline(true)
    try await alice.mutate(setTodo, todo("unsent"))

    let bob = try await open(server, store, "bob")
    #expect(await titles(bob).isEmpty)
    #expect(await bob.pendingMutations.isEmpty)
    #expect(await bob.clientId != alice.clientId)
    await server.setOffline(false)
    try await bob.sync()
    #expect(Set(await server.rows.keys) == ["synced"])

    let back = try await open(server, store, "alice")
    #expect(await titles(back) == ["unsent"])
    try await back.sync()
    #expect(Set(await server.rows.keys) == ["synced", "unsent"])
    #expect(await back.pendingMutations.isEmpty)
  }

  @Test func aReplicaThatNamesNobodyIsNotTakenForTheFirstUserToAsk() async throws {
    let store = MemoryClientStore()
    let before = try await open(FakeServer(), store, nil)
    try await before.mutate(setTodo, todo("whose?"))
    #expect(await titles(try await open(FakeServer(), store, "alice")).isEmpty)
    // Left alone when the app doesn't say who it is for.
    #expect(await (try await open(FakeServer(), store, nil)).identity == "alice")
  }

  @Test func aPullTheResetOvertakesIsNotAppliedForTheNextUser() async throws {
    let slow = SlowPull(patch: [.put(collection: "todos", id: "hers", version: 1, value: ["id": "hers", "title": "hers"])])
    let store = MemoryClientStore()
    let engine = try await open(slow, store, "alice")
    let sync = Task { try await engine.sync() }
    await slow.pulling()
    try await engine.reset(identity: "bob", transport: FakeServer())
    await slow.answer()
    await #expect(throws: CancellationError.self) { try await sync.value }
    #expect(await titles(engine).isEmpty)
    #expect(try await store.load()?.cookie == nil)
    #expect(try await store.load()?.identity == "bob")
    #expect(await engine.currentStatus.lastError == nil)
  }

  @Test func theLoopGoesOnAsTheNextUser() async throws {
    let engine = try await open(Refusing(), MemoryClientStore(), "alice")
    await engine.start()
    for _ in 0..<200 where await engine.currentStatus.lastError == nil { try await Task.sleep(for: .milliseconds(5)) }
    try await engine.reset(identity: "bob", transport: FakeServer())
    for _ in 0..<200 where await !engine.currentStatus.connected { try await Task.sleep(for: .milliseconds(5)) }
    #expect(await engine.currentStatus.connected)
    await engine.stop()
  }

  @Test func aReplicaOfTheFirstFormatIsStillRead() async throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("legation-\(UUID().uuidString).json")
    defer { try? FileManager.default.removeItem(at: url) }
    try Data(
      #"""
      {"format":1,"clientGroupId":"g","clientId":"c","cookie":"k","nextMutationId":2,"subscriptions":[],
       "confirmed":{"todos":{"1":{"id":"1","version":1,"value":{"id":"1"}}}},
       "pending":[{"clientId":"c","mutationId":1,"mutator":"todo/set","args":{"id":"2"},"createdAt":1}]}
      """#.utf8
    ).write(to: url)
    let store = FileClientStore(url: url)
    let snapshot = try #require(try await store.load())
    #expect(snapshot.confirmed["todos", "1"]?.version == 1)
    #expect(snapshot.pending.count == 1)
    #expect(snapshot.identity == nil)
    try await store.save(snapshot)
    #expect(try await store.load() == snapshot)
  }
}

struct Refusing: SyncTransport {
  func push(_ request: PushRequest) async throws -> PushResponse { PushResponse(lastMutationIds: [:]) }
  func pull(_ request: PullRequest) async throws -> PullResponse {
    throw SyncError.syncRejected(reason: .unauthorized, message: "signed out")
  }
  func pokes(clientGroupId: String) -> AsyncThrowingStream<Poke, Error> { AsyncThrowingStream { $0.finish() } }
}

/// Holds a pull's answer until told to give it, whether or not anyone still waits.
actor SlowPull: SyncTransport {
  let patch: [PatchOp]
  private var waiting: [CheckedContinuation<Void, Never>] = []
  private var held: CheckedContinuation<Void, Never>?

  init(patch: [PatchOp]) { self.patch = patch }

  func pulling() async {
    if held == nil { await withCheckedContinuation { waiting.append($0) } }
  }
  func answer() { held?.resume() }

  func push(_ request: PushRequest) async throws -> PushResponse { PushResponse(lastMutationIds: [:]) }
  func pull(_ request: PullRequest) async throws -> PullResponse {
    await withCheckedContinuation {
      held = $0
      for waiter in waiting { waiter.resume() }
    }
    return PullResponse(cookie: "hers", patch: patch, lastMutationIds: [:])
  }
  nonisolated func pokes(clientGroupId: String) -> AsyncThrowingStream<Poke, Error> {
    AsyncThrowingStream { $0.finish() }
  }
}
