import Foundation
import Legation

// The todo vocabulary, matching the TypeScript todo example's domain
// (examples/todo/src/lib/domain.ts) and the native todo server: one
// `todos` collection, the `todo/set` / `todo/remove` mutations, two reads.

/// A todo row, in the shape the server stores and sends.
public struct Todo: Codable, Sendable, Hashable, Identifiable {
  public var id: String
  public var title: String
  public var done: Bool
  /// Client wall-clock at creation, in milliseconds: the read's sort key.
  public var createdAt: Double

  public init(id: String = UUID().uuidString, title: String, done: Bool = false, createdAt: Double? = nil) {
    self.id = id
    self.title = title
    self.done = done
    self.createdAt = createdAt ?? (Date().timeIntervalSince1970 * 1000).rounded()
  }
}

/// The args of `todo/remove`.
public struct RemoveArgs: Codable, Sendable {
  public var id: String
  public init(id: String) { self.id = id }
}

public enum Todos {
  public static let collection = "todos"

  /// Create or replace a todo. The body is the optimistic prediction; it
  /// re-runs on every rebase, so it is a plain keyed put.
  public static let set = Mutator<Todo>("todo/set") { todo, tx in try tx.put(collection, todo.id, todo) }

  /// Delete a todo.
  public static let remove = Mutator<RemoveArgs>("todo/remove") { args, tx in tx.del(collection, args.id) }

  public static let mutators = [set.erased, remove.erased]

  /// Every todo, oldest first: what the list shows, and the one subscription.
  public static let all = Subset(collection: collection, orderBy: [OrderBy("createdAt")])

  /// The incomplete todos, a local read over the same rows.
  public static let active = Subset(collection: collection, where: .eq("done", false), orderBy: [OrderBy("createdAt")])

  /// The completed todos.
  public static let completed = Subset(collection: collection, where: .eq("done", true), orderBy: [OrderBy("createdAt")])

  /// The client group the example syncs as: one replica per store.
  public static let clientGroupId = "swift-todo"

  /// The sync server's origin: `LEGATION_SYNC_ORIGIN`, else the native todo server's default.
  public static var origin: URL {
    ProcessInfo.processInfo.environment["LEGATION_SYNC_ORIGIN"].flatMap(URL.init(string:))
      ?? URL(string: "http://127.0.0.1:8787")!
  }

  /// Open the replica in `store`, pin the list's read, and return the engine.
  public static func open(store: any ClientStore, origin: URL = origin, clientGroupId: String = clientGroupId)
    async throws -> SyncEngine
  {
    let engine = try await SyncEngine(
      transport: HTTPSyncTransport(origin: origin), store: store, mutators: mutators,
      clientGroupId: clientGroupId)
    try await engine.subscribe(all)
    return engine
  }
}
