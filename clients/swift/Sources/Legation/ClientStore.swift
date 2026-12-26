import Foundation

/// Everything a replica persists: the confirmed rows, the cookie they are
/// at, the journal of unacknowledged mutations, and the subscriptions. It
/// plays the part of the browser client's `ClientStore` (IndexedDB there).
/// The JSON layout is this port's own; it is not the TypeScript store's.
public struct ReplicaSnapshot: Codable, Sendable, Equatable {
  public static let currentFormat = 2

  public var format: Int = ReplicaSnapshot.currentFormat
  public var clientGroupId: String
  public var clientId: String
  public var cookie: String?
  /// The id the next journaled mutation takes (sequential from 1 per client).
  public var nextMutationId: Int
  /// Confirmed rows: the server's state as of `cookie`, by collection then id.
  public var confirmed: ReplicaRows
  /// Unacknowledged mutations, in journal order.
  public var pending: [Mutation]
  public var subscriptions: [Subset]
  /// Whose replica this is: the fingerprint it was last opened or reset for.
  public var identity: String?
  /// What other identities left unsent, until each is back.
  public var held: [HeldWork]

  public init(clientGroupId: String, clientId: String) {
    self.clientGroupId = clientGroupId
    self.clientId = clientId
    self.cookie = nil
    self.nextMutationId = 1
    self.confirmed = ReplicaRows()
    self.pending = []
    self.subscriptions = []
    self.identity = nil
    self.held = []
  }

  /// This replica for `next`. When it was another identity's, the rows, the
  /// cookie and the subscriptions go, their journal is held back for them, and
  /// `next` starts under a client id of its own, or picks up what it left unsent.
  func adopted(by next: String, newClientId: String) -> ReplicaSnapshot {
    if let identity, identity.isExactly(next) { return self }
    let back = held.first { $0.identity.isExactly(next) }
    var adopted = ReplicaSnapshot(clientGroupId: clientGroupId, clientId: back?.clientId ?? newClientId)
    adopted.nextMutationId = back?.nextMutationId ?? 1
    adopted.pending = back?.pending ?? []
    adopted.identity = next
    adopted.held = held.filter { !$0.identity.isExactly(next) }
    if !pending.isEmpty {
      adopted.held.append(
        HeldWork(
          identity: identity ?? HeldWork.unstamped, clientId: clientId, nextMutationId: nextMutationId,
          pending: pending))
    }
    return adopted
  }
}

/// One identity's unsent mutations, with the client id and sequence they belong to.
public struct HeldWork: Codable, Sendable, Equatable {
  /// Whose a replica is that was written before it recorded one: nobody's.
  static let unstamped = "@legation/unstamped"

  public var identity: String
  public var clientId: String
  public var nextMutationId: Int
  public var pending: [Mutation]
}

extension ReplicaSnapshot {
  private enum CodingKeys: String, CodingKey {
    case format, clientGroupId, clientId, cookie, nextMutationId, confirmed, pending, subscriptions, identity, held
  }

  /// Reads this layout and format 1, which kept rows in objects keyed by id and
  /// recorded no identity.
  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    let format = try container.decode(Int.self, forKey: .format)
    guard format == 1 || format == Self.currentFormat else {
      throw DecodingError.dataCorruptedError(
        forKey: .format, in: container, debugDescription: "Unknown replica format \(format)")
    }
    self.init(
      clientGroupId: try container.decode(String.self, forKey: .clientGroupId),
      clientId: try container.decode(String.self, forKey: .clientId))
    cookie = try container.decodeIfPresent(String.self, forKey: .cookie)
    nextMutationId = try container.decode(Int.self, forKey: .nextMutationId)
    pending = try container.decode([Mutation].self, forKey: .pending)
    subscriptions = try container.decode([Subset].self, forKey: .subscriptions)
    if format == 1 {
      for (collection, rows) in try container.decode([String: [String: Row]].self, forKey: .confirmed) {
        for row in rows.values { confirmed[collection, row.id] = row }
      }
    } else {
      confirmed = try container.decode(ReplicaRows.self, forKey: .confirmed)
      identity = try container.decodeIfPresent(String.self, forKey: .identity)
      held = try container.decode([HeldWork].self, forKey: .held)
    }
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
    struct Layout: Decodable { let format: Int }
    let data = try Data(contentsOf: url)
    // A layout from a later build starts over rather than misreading rows.
    guard try JSONDecoder().decode(Layout.self, from: data).format <= ReplicaSnapshot.currentFormat else {
      return nil
    }
    return try JSONDecoder().decode(ReplicaSnapshot.self, from: data)
  }

  public func save(_ snapshot: ReplicaSnapshot) async throws {
    try JSONEncoder().encode(snapshot).write(to: url, options: .atomic)
  }
}
