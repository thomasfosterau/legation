import Foundation

/// The rows a mutator's optimistic body reads and writes: the local view as
/// it stands before this mutation, with every earlier pending mutation applied.
public struct WriteTransaction: Sendable {
  var collections: [String: [String: Row]]

  /// A row's current value, or `nil` when absent.
  public func get(_ collection: String, _ id: String) -> JSONValue? {
    collections[collection]?[id]?.value
  }

  /// A row decoded to an app type, or `nil` when absent.
  public func get<T: Decodable>(_ type: T.Type, _ collection: String, _ id: String) throws -> T? {
    try get(collection, id).map { try JSONCoding.decode(type, from: $0) }
  }

  /// Every row of a collection, in no particular order.
  public func scan(_ collection: String) -> [Row] {
    Array(collections[collection]?.values ?? [:].values)
  }

  /// Create or replace a row. An optimistic row keeps its confirmed version
  /// until the server's patch replaces it.
  public mutating func put(_ collection: String, _ id: String, _ value: JSONValue) {
    let version = collections[collection]?[id]?.version ?? .null
    collections[collection, default: [:]][id] = Row(id: id, version: version, value: value)
  }

  /// Create or replace a row from an app type.
  public mutating func put<T: Encodable>(_ collection: String, _ id: String, _ value: T) throws {
    put(collection, id, try JSONCoding.encode(value))
  }

  /// Delete a row; a no-op when it is absent.
  public mutating func del(_ collection: String, _ id: String) {
    collections[collection]?[id] = nil
  }
}

/// A named, schema-typed write (the port of `Mutation.Service`). Its body is
/// the client's optimistic prediction: it runs when the mutation is issued
/// and again on every rebase, so it must be idempotent and deterministic. The
/// server runs its own authoritative handler under the same name.
public struct Mutator<Args: Codable & Sendable>: Sendable {
  public let name: String
  let body: @Sendable (Args, inout WriteTransaction) throws -> Void

  public init(_ name: String, body: @escaping @Sendable (Args, inout WriteTransaction) throws -> Void) {
    self.name = name
    self.body = body
  }

  /// The type-erased form the engine replays from the journal.
  public var erased: AnyMutator {
    AnyMutator(name: name) { args, tx in try self.body(JSONCoding.decode(Args.self, from: args), &tx) }
  }
}

/// A mutator with its args erased to their encoded form, as the journal holds them.
public struct AnyMutator: Sendable {
  public let name: String
  let apply: @Sendable (JSONValue, inout WriteTransaction) throws -> Void
}
