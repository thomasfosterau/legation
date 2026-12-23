import Foundation

/// Everything a replica persists: the confirmed rows, the cookie they are
/// at, the journal of unacknowledged mutations, and the subscriptions. It
/// plays the part of the browser client's `ClientStore` (IndexedDB there).
/// The JSON layout is this port's own; it is not the TypeScript store's.
public struct ReplicaSnapshot: Codable, Sendable, Equatable {
  public static let currentFormat = 1

  public var format: Int = ReplicaSnapshot.currentFormat
  public var clientGroupId: String
  public var clientId: String
  public var cookie: String?
  /// The id the next journaled mutation takes (sequential from 1 per client).
  public var nextMutationId: Int
  /// Confirmed rows: the server's state as of `cookie`, by collection then id.
  public var confirmed: [String: [String: Row]]
  /// Unacknowledged mutations, in journal order.
  public var pending: [Mutation]
  public var subscriptions: [Subset]

  public init(clientGroupId: String, clientId: String) {
    self.clientGroupId = clientGroupId
    self.clientId = clientId
    self.cookie = nil
    self.nextMutationId = 1
    self.confirmed = [:]
    self.pending = []
    self.subscriptions = []
  }
}

/// Durable storage for one replica.
public protocol ClientStore: Sendable {
  func load() async throws -> ReplicaSnapshot?
  func save(_ snapshot: ReplicaSnapshot) async throws
}

/// A replica that lives only as long as the process: for tests and previews.
public actor MemoryClientStore: ClientStore {
  private var snapshot: ReplicaSnapshot?

  public init(_ snapshot: ReplicaSnapshot? = nil) { self.snapshot = snapshot }

  public func load() async throws -> ReplicaSnapshot? { snapshot }
  public func save(_ snapshot: ReplicaSnapshot) async throws { self.snapshot = snapshot }
}

/// A replica persisted as one JSON file, replaced atomically on each save.
/// Small replicas only: every save rewrites the file. A SQLite or SwiftData
/// store is the production answer behind the same protocol.
public struct FileClientStore: ClientStore {
  public let url: URL

  public init(url: URL) { self.url = url }

  /// The default location: `<Application Support>/legation/<name>.json`.
  public static func applicationSupport(named name: String) throws -> FileClientStore {
    let base = try FileManager.default.url(
      for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
    let directory = base.appendingPathComponent("legation", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    return FileClientStore(url: directory.appendingPathComponent("\(name).json"))
  }

  public func load() async throws -> ReplicaSnapshot? {
    guard FileManager.default.fileExists(atPath: url.path) else { return nil }
    let snapshot = try JSONDecoder().decode(ReplicaSnapshot.self, from: Data(contentsOf: url))
    // An unknown layout starts over rather than misreading rows.
    return snapshot.format == ReplicaSnapshot.currentFormat ? snapshot : nil
  }

  public func save(_ snapshot: ReplicaSnapshot) async throws {
    try JSONEncoder().encode(snapshot).write(to: url, options: .atomic)
  }
}
