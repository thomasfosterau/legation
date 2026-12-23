import Foundation

// The sync protocol's messages (packages/effect/src/Protocol.ts, ADR-0008) in
// their encoded (wire) form. Field names and optionality match the Effect
// schemas exactly: these types are protocol, not a convenience layer.

/// One invocation of a mutator: name, args and a per-client sequence number.
public struct Mutation: Codable, Sendable, Hashable {
  public var clientId: String
  /// Sequential per client from 1: the server applies each id exactly once, in order.
  public var mutationId: Int
  public var mutator: String
  public var args: JSONValue
  /// Client wall-clock at creation, in milliseconds; informational only.
  public var createdAt: Double

  public init(clientId: String, mutationId: Int, mutator: String, args: JSONValue, createdAt: Double) {
    self.clientId = clientId
    self.mutationId = mutationId
    self.mutator = mutator
    self.args = args
    self.createdAt = createdAt
  }
}

/// Push request: pending mutations in journal order.
public struct PushRequest: Codable, Sendable, Hashable {
  public var clientGroupId: String
  public var mutations: [Mutation]
  public var schemaVersion: String?
}

/// A mutation the backend permanently rejected: acknowledged, but not applied.
public struct RejectedMutation: Codable, Sendable, Hashable {
  public var clientId: String
  public var mutationId: Int
  public var reason: String
}

/// Push response: the highest applied mutation id per client.
public struct PushResponse: Codable, Sendable, Hashable {
  public var lastMutationIds: [String: Int]
  public var rejected: [RejectedMutation]?
}

/// A row version: a string or a finite number.
public typealias RowVersion = JSONValue

/// One patch operation of a pull response.
public enum PatchOp: Codable, Sendable, Hashable {
  case put(collection: String, id: String, version: RowVersion, value: JSONValue)
  case del(collection: String, id: String)
  /// Reset the client's view: sent when the server does not recognise the cookie.
  case clear

  private enum CodingKeys: String, CodingKey { case _tag, collection, id, version, value }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    switch try container.decode(String.self, forKey: ._tag) {
    case "Put":
      self = .put(
        collection: try container.decode(String.self, forKey: .collection),
        id: try container.decode(String.self, forKey: .id),
        version: try container.decode(JSONValue.self, forKey: .version),
        value: try container.decodeIfPresent(JSONValue.self, forKey: .value) ?? .null)
    case "Del":
      self = .del(
        collection: try container.decode(String.self, forKey: .collection),
        id: try container.decode(String.self, forKey: .id))
    case "Clear":
      self = .clear
    case let tag:
      throw DecodingError.dataCorruptedError(
        forKey: ._tag, in: container, debugDescription: "Unknown patch op \(tag)")
    }
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    switch self {
    case .put(let collection, let id, let version, let value):
      try container.encode("Put", forKey: ._tag)
      try container.encode(collection, forKey: .collection)
      try container.encode(id, forKey: .id)
      try container.encode(version, forKey: .version)
      try container.encode(value, forKey: .value)
    case .del(let collection, let id):
      try container.encode("Del", forKey: ._tag)
      try container.encode(collection, forKey: .collection)
      try container.encode(id, forKey: .id)
    case .clear:
      try container.encode("Clear", forKey: ._tag)
    }
  }
}

/// A named-query subscription, resolved to a subset server-side.
public struct NamedSubscription: Codable, Sendable, Hashable {
  public var name: String
  public var args: JSONValue
}

/// Pull request: what the client has (cookie) and wants (subsets).
public struct PullRequest: Codable, Sendable, Hashable {
  public var clientGroupId: String
  /// The previous pull's cookie; absent on first sync.
  public var cookie: String?
  public var subscriptions: [Subset]
  public var namedSubscriptions: [NamedSubscription]?
  public var schemaVersion: String?
}

/// Pull response: a patch to the new cookie, plus mutation acknowledgements.
public struct PullResponse: Codable, Sendable, Hashable {
  public var cookie: String
  public var patch: [PatchOp]
  public var lastMutationIds: [String: Int]
  public var rejected: [RejectedMutation]?
  /// Each subscription's total match count, in request order, when the backend can count.
  public var totals: [Int]?
}

/// A contentless "pull soon" hint. The server sends `reason: null` when it has none.
public struct Poke: Codable, Sendable, Hashable {
  public var reason: String?

  public init(reason: String? = nil) { self.reason = reason }

  /// Yielded by a transport when its poke stream opens; never sent by a server.
  public static let connected = Poke(reason: "legation-swift/connected")
}

// ─── Subsets and predicates ─────────────────────────────────────────────────

/// One sort term: a top-level field plus direction.
public struct OrderBy: Codable, Sendable, Hashable {
  public enum Direction: String, Codable, Sendable { case asc, desc }
  public var field: String
  public var direction: Direction

  public init(_ field: String, _ direction: Direction = .asc) {
    self.field = field
    self.direction = direction
  }
}

/// A collection subset: the subscription unit of the protocol and the shape of
/// a local read (packages/effect/src/Subset.ts).
public struct Subset: Codable, Sendable, Hashable {
  public var collection: String
  public var `where`: Predicate
  /// Required on the wire, even when empty.
  public var orderBy: [OrderBy]
  public var limit: Int?
  /// Opaque continuation: rows strictly after the row with this id.
  public var cursor: String?

  public init(
    collection: String, where predicate: Predicate = .true, orderBy: [OrderBy] = [],
    limit: Int? = nil, cursor: String? = nil
  ) {
    self.collection = collection
    self.where = predicate
    self.orderBy = orderBy
    self.limit = limit
    self.cursor = cursor
  }

  /// A stable identity for the subset.
  public var key: String { JSONCoding.canonical(self) }
}

/// The filter grammar (ADR-0028), as the client may send it. `InSet` is
/// server-authored only and has no case here.
public indirect enum Predicate: Codable, Sendable, Hashable {
  public enum Comparison: String, Codable, Sendable { case eq, ne, gt, gte, lt, lte }

  case `true`
  case compare(op: Comparison, field: String, value: JSONValue)
  case `in`(field: String, values: [JSONValue])
  case notIn(field: String, values: [JSONValue])
  case isNull(field: String, negated: Bool = false)
  case and([Predicate])
  case or([Predicate])
  case not(Predicate)
  case exists(collection: String, localField: String, foreignField: String, where: Predicate)

  public static func eq(_ field: String, _ value: JSONValue) -> Predicate {
    .compare(op: .eq, field: field, value: value)
  }

  private enum CodingKeys: String, CodingKey {
    case _tag, op, field, value, values, negated, predicates, predicate, collection, localField,
      foreignField, `where`
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    switch try c.decode(String.self, forKey: ._tag) {
    case "True": self = .true
    case "Compare":
      self = .compare(
        op: try c.decode(Comparison.self, forKey: .op), field: try c.decode(String.self, forKey: .field),
        value: try c.decode(JSONValue.self, forKey: .value))
    case "In":
      self = .in(field: try c.decode(String.self, forKey: .field), values: try c.decode([JSONValue].self, forKey: .values))
    case "NotIn":
      self = .notIn(
        field: try c.decode(String.self, forKey: .field), values: try c.decode([JSONValue].self, forKey: .values))
    case "IsNull":
      self = .isNull(
        field: try c.decode(String.self, forKey: .field),
        negated: try c.decodeIfPresent(Bool.self, forKey: .negated) ?? false)
    case "And": self = .and(try c.decode([Predicate].self, forKey: .predicates))
    case "Or": self = .or(try c.decode([Predicate].self, forKey: .predicates))
    case "Not": self = .not(try c.decode(Predicate.self, forKey: .predicate))
    case "Exists":
      self = .exists(
        collection: try c.decode(String.self, forKey: .collection),
        localField: try c.decode(String.self, forKey: .localField),
        foreignField: try c.decode(String.self, forKey: .foreignField),
        where: try c.decode(Predicate.self, forKey: .where))
    case let tag:
      throw DecodingError.dataCorruptedError(forKey: ._tag, in: c, debugDescription: "Unknown predicate \(tag)")
    }
  }

  public func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    switch self {
    case .true:
      try c.encode("True", forKey: ._tag)
    case .compare(let op, let field, let value):
      try c.encode("Compare", forKey: ._tag)
      try c.encode(op, forKey: .op)
      try c.encode(field, forKey: .field)
      try c.encode(value, forKey: .value)
    case .in(let field, let values):
      try c.encode("In", forKey: ._tag)
      try c.encode(field, forKey: .field)
      try c.encode(values, forKey: .values)
    case .notIn(let field, let values):
      try c.encode("NotIn", forKey: ._tag)
      try c.encode(field, forKey: .field)
      try c.encode(values, forKey: .values)
    case .isNull(let field, let negated):
      try c.encode("IsNull", forKey: ._tag)
      try c.encode(field, forKey: .field)
      if negated { try c.encode(true, forKey: .negated) }
    case .and(let predicates):
      try c.encode("And", forKey: ._tag)
      try c.encode(predicates, forKey: .predicates)
    case .or(let predicates):
      try c.encode("Or", forKey: ._tag)
      try c.encode(predicates, forKey: .predicates)
    case .not(let predicate):
      try c.encode("Not", forKey: ._tag)
      try c.encode(predicate, forKey: .predicate)
    case .exists(let collection, let localField, let foreignField, let predicate):
      try c.encode("Exists", forKey: ._tag)
      try c.encode(collection, forKey: .collection)
      try c.encode(localField, forKey: .localField)
      try c.encode(foreignField, forKey: .foreignField)
      try c.encode(predicate, forKey: .where)
    }
  }
}
