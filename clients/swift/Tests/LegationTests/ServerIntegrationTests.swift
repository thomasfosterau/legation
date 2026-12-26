import Foundation
import Testing

@testable import Legation

/// Against a real legation sync server serving the todo domain, e.g.
/// `examples/native-server`: set `LEGATION_SYNC_ORIGIN=http://127.0.0.1:8787`.
/// Skipped without it.
@Suite(.enabled(if: ProcessInfo.processInfo.environment["LEGATION_SYNC_ORIGIN"] != nil))
struct ServerIntegrationTests {
  let origin = URL(string: ProcessInfo.processInfo.environment["LEGATION_SYNC_ORIGIN"] ?? "http://127.0.0.1:8787")!

  func engine(group: String) async throws -> SyncEngine {
    let engine = try await SyncEngine(
      transport: HTTPSyncTransport(origin: origin), store: MemoryClientStore(),
      mutators: [setTodo.erased, removeTodo.erased], clientGroupId: group, pollInterval: .seconds(60))
    try await engine.subscribe(allTodos)
    return engine
  }

  /// Waits for `condition`, failing after `seconds`.
  func eventually(_ seconds: Double = 10, _ condition: () async -> Bool) async -> Bool {
    let deadline = Date().addingTimeInterval(seconds)
    while Date() < deadline {
      if await condition() { return true }
      try? await Task.sleep(for: .milliseconds(50))
    }
    return false
  }

  @Test func aWriteOnOneClientReachesAnotherThroughAPoke() async throws {
    let run = UUID().uuidString.prefix(8)
    let writer = try await engine(group: "swift-writer-\(run)")
    let reader = try await engine(group: "swift-reader-\(run)")
    try await writer.sync()
    try await reader.sync()
    // The reader syncs on pokes alone: its poll is a minute away. Give its
    // poke stream a moment to register with the server.
    await reader.start()
    try await Task.sleep(for: .seconds(1))

    let id = "swift-\(run)"
    try await writer.mutate(setTodo, Todo(id: id, title: "from swift", done: false, createdAt: 1))
    try await writer.sync()
    #expect(await writer.pendingMutations.isEmpty)
    #expect(await writer.query(allTodos).first { $0.id == id }?.version != .null)

    #expect(await eventually { await reader.query(allTodos).contains { $0.id == id } })
    #expect(await reader.currentStatus.live)

    try await writer.mutate(removeTodo, RemoveArgs(id: id))
    try await writer.sync()
    #expect(await eventually { await !reader.query(allTodos).contains { $0.id == id } })
    await reader.stop()
  }

  @Test func theServerRefusesAGapAndTheEngineReportsIt() async throws {
    let transport = HTTPSyncTransport(origin: origin)
    let mutation = Mutation(
      clientId: "swift-gap-\(UUID().uuidString)", mutationId: 2, mutator: "todo/set",
      args: ["id": "gap", "title": "gap", "done": false, "createdAt": 1], createdAt: 1)
    await #expect {
      try await transport.push(PushRequest(clientGroupId: "swift-gap", mutations: [mutation]))
    } throws: { error in
      // The server logs what was wrong, and tells the client no more than this.
      guard case SyncError.syncRejected(reason: .unavailable, _) = error else { return false }
      return true
    }
  }
}
