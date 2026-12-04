import Foundation
import Testing

@testable import Legation

struct Todo: Codable, Sendable, Equatable {
  var id: String
  var title: String
  var done: Bool
  var createdAt: Double
}

let setTodo = Mutator<Todo>("todo/set") { todo, tx in try tx.put("todos", todo.id, todo) }
struct RemoveArgs: Codable, Sendable { var id: String }
let removeTodo = Mutator<RemoveArgs>("todo/remove") { args, tx in tx.del("todos", args.id) }
let allTodos = Subset(collection: "todos", orderBy: [OrderBy("createdAt")])

/// A server in miniature with the real one's observable rules: a per-client
/// ledger that skips applied ids and refuses gaps, authoritative handlers,
/// rejection of a `todo/set` whose title is empty, and a patch per pull
/// (`Clear` plus every row when the cookie is unknown, else the diff).
actor FakeServer: SyncTransport {
  var rows: [String: Row] = [:]
  var ledger: [String: Int] = [:]
  var rejected: [RejectedMutation] = []
  var cookies: [String: [String: Row]] = [:]
  var version = 0
  var offline = false
  /// Refuse pushes but serve pulls, as a server rejecting writes would.
  var refusePushes = false

  func setOffline(_ value: Bool) { offline = value }
  func setRefusePushes(_ value: Bool) { refusePushes = value }

  /// A write by someone else, straight into the backend.
  func remoteWrite(_ todo: Todo) throws {
    version += 1
    rows[todo.id] = Row(id: todo.id, version: .number(Double(version)), value: try JSONCoding.encode(todo))
  }

  func push(_ request: PushRequest) async throws -> PushResponse {
    if offline || refusePushes { throw SyncError.transport("offline") }
    for mutation in request.mutations {
      let last = ledger[mutation.clientId] ?? 0
      if mutation.mutationId <= last { continue }
      guard mutation.mutationId == last + 1 else { throw SyncError.server("Mutation id gap") }
      ledger[mutation.clientId] = mutation.mutationId
      version += 1
      switch mutation.mutator {
      case "todo/set":
        let todo = try JSONCoding.decode(Todo.self, from: mutation.args)
        if todo.title.isEmpty {
          rejected.append(.init(clientId: mutation.clientId, mutationId: mutation.mutationId, reason: "empty title"))
        } else {
          rows[todo.id] = Row(id: todo.id, version: .number(Double(version)), value: mutation.args)
        }
      case "todo/remove":
        rows[try JSONCoding.decode(RemoveArgs.self, from: mutation.args).id] = nil
      default:
        throw SyncError.server("Unknown mutator: \(mutation.mutator)")
      }
    }
    return PushResponse(lastMutationIds: ledger, rejected: rejected)
  }

  func pull(_ request: PullRequest) async throws -> PullResponse {
    if offline { throw SyncError.transport("offline") }
    let covered = request.subscriptions.isEmpty ? [:] : rows
    var patch: [PatchOp] = []
    if let cookie = request.cookie, let previous = cookies[cookie] {
      for (id, row) in covered where previous[id] != row {
        patch.append(.put(collection: "todos", id: id, version: row.version, value: row.value))
      }
      for id in previous.keys where covered[id] == nil { patch.append(.del(collection: "todos", id: id)) }
    } else {
      patch.append(.clear)
      for (id, row) in covered { patch.append(.put(collection: "todos", id: id, version: row.version, value: row.value)) }
    }
    let cookie = "c\(cookies.count + 1)"
    cookies[cookie] = covered
    return PullResponse(cookie: cookie, patch: patch, lastMutationIds: ledger, rejected: rejected, totals: nil)
  }

  nonisolated func pokes(clientGroupId: String) -> AsyncThrowingStream<Poke, Error> {
    AsyncThrowingStream { $0.finish() }
  }
}

func makeEngine(
  _ server: FakeServer, store: any ClientStore = MemoryClientStore(), group: String = "g"
) async throws -> SyncEngine {
  let engine = try await SyncEngine(
    transport: server, store: store, mutators: [setTodo.erased, removeTodo.erased], clientGroupId: group)
  try await engine.subscribe(allTodos)
  return engine
}

func titles(_ engine: SyncEngine) async -> [String] {
  await engine.query(allTodos).compactMap { $0.value["title"]?.stringValue }
}

@Suite struct EngineTests {
  @Test func aMutationIsVisibleAtOnceAndConfirmedByThePull() async throws {
    let server = FakeServer()
    await server.setOffline(true)
    let engine = try await makeEngine(server)
    try await engine.mutate(setTodo, Todo(id: "1", title: "milk", done: false, createdAt: 1))
    #expect(await titles(engine) == ["milk"])
    #expect(await engine.pendingMutations.count == 1)
    // The optimistic row has no server version yet.
    #expect(await engine.query(allTodos).first?.version == .null)

    await server.setOffline(false)
    try await engine.sync()
    #expect(await engine.pendingMutations.isEmpty)
    #expect(await engine.query(allTodos).first?.version == 1)
    #expect(await titles(engine) == ["milk"])
  }

  @Test func pendingMutationsRebaseOverRemoteChanges() async throws {
    let server = FakeServer()
    let engine = try await makeEngine(server)
    try await server.remoteWrite(Todo(id: "1", title: "remote", done: false, createdAt: 1))
    try await engine.sync()
    #expect(await titles(engine) == ["remote"])

    // A local edit pends while the server's copy changes again.
    await server.setRefusePushes(true)
    try await engine.mutate(setTodo, Todo(id: "1", title: "local", done: true, createdAt: 1))
    try await server.remoteWrite(Todo(id: "1", title: "remote 2", done: false, createdAt: 1))
    try await server.remoteWrite(Todo(id: "2", title: "other", done: false, createdAt: 2))

    // The push fails, but the pull still lands the new confirmed state, and
    // the pending edit replays on top of it.
    await #expect(throws: SyncError.self) { try await engine.sync() }
    #expect(await titles(engine) == ["local", "other"])
    #expect(await engine.pendingMutations.count == 1)

    await server.setRefusePushes(false)
    try await engine.sync()
    #expect(await titles(engine) == ["local", "other"])
    #expect(await engine.pendingMutations.isEmpty)
  }

  @Test func aRejectedMutationSettlesAsRejectedAndItsOverlayDrops() async throws {
    let server = FakeServer()
    let engine = try await makeEngine(server)
    let outcomes = await engine.outcomes()
    try await engine.mutate(setTodo, Todo(id: "1", title: "", done: false, createdAt: 1))
    #expect(await engine.query(allTodos).count == 1)
    try await engine.sync()
    #expect(await engine.query(allTodos).isEmpty)
    var iterator = outcomes.makeAsyncIterator()
    #expect(await iterator.next() == .rejected(mutationId: 1, reason: "empty title"))
  }

  @Test func theJournalSurvivesARestartAndIdsContinue() async throws {
    let server = FakeServer()
    let store = MemoryClientStore()
    await server.setOffline(true)
    do {
      let engine = try await makeEngine(server, store: store)
      try await engine.mutate(setTodo, Todo(id: "1", title: "a", done: false, createdAt: 1))
      try await engine.mutate(setTodo, Todo(id: "2", title: "b", done: false, createdAt: 2))
    }
    let reopened = try await makeEngine(server, store: store)
    #expect(await titles(reopened) == ["a", "b"])
    #expect(await reopened.pendingMutations.map(\.mutationId) == [1, 2])
    try await reopened.mutate(removeTodo, RemoveArgs(id: "1"))
    #expect(await reopened.pendingMutations.map(\.mutationId) == [1, 2, 3])

    await server.setOffline(false)
    try await reopened.sync()
    #expect(await titles(reopened) == ["b"])
    #expect(await server.ledger == [await reopened.clientId: 3])
  }

  @Test func aRepeatedPushIsSkippedNotReapplied() async throws {
    let server = FakeServer()
    let store = MemoryClientStore()
    let engine = try await makeEngine(server, store: store)
    try await engine.mutate(setTodo, Todo(id: "1", title: "a", done: false, createdAt: 1))
    // Push lands, but the pull fails: the mutation stays pending.
    _ = try await server.push(PushRequest(clientGroupId: "g", mutations: await engine.pendingMutations))
    let reopened = try await makeEngine(server, store: store)
    try await reopened.sync()
    #expect(await reopened.pendingMutations.isEmpty)
    #expect(await titles(reopened) == ["a"])
  }

  @Test func observeEmitsOnlyWhenTheRowsChange() async throws {
    let server = FakeServer()
    let engine = try await makeEngine(server)
    let done = Subset(collection: "todos", where: .eq("done", true))
    var updates = await engine.observe(done).makeAsyncIterator()
    #expect(await updates.next() == [])
    try await engine.mutate(setTodo, Todo(id: "1", title: "a", done: false, createdAt: 1))
    try await engine.mutate(setTodo, Todo(id: "1", title: "a", done: true, createdAt: 1))
    let rows = await updates.next()
    #expect(rows?.map(\.id) == ["1"])
  }

  @Test func theFileStoreRoundTrips() async throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("legation-\(UUID().uuidString).json")
    defer { try? FileManager.default.removeItem(at: url) }
    let store = FileClientStore(url: url)
    #expect(try await store.load() == nil)
    var snapshot = ReplicaSnapshot(clientGroupId: "g", clientId: "c")
    snapshot.confirmed = ["todos": ["1": Row(id: "1", version: "v1", value: ["id": "1"])]]
    snapshot.subscriptions = [allTodos]
    try await store.save(snapshot)
    #expect(try await store.load() == snapshot)
  }
}
