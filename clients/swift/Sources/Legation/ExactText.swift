/// Text that equals only the same code points. Swift's `String` treats
/// canonically equivalent text as equal ("K" and U+212A, the Kelvin sign), but the
/// server and the browser client do not, so an id keyed by `String` could take
/// another row's place.
struct ExactText: Hashable, Sendable {
  let text: String

  init(_ text: String) { self.text = text }

  static func == (a: ExactText, b: ExactText) -> Bool { a.text.isExactly(b.text) }

  func hash(into hasher: inout Hasher) {
    for byte in text.utf8 { hasher.combine(byte) }
    hasher.combine(0xFF as UInt8)
  }
}

extension String {
  /// Whether `other` has the same code points, not merely an equivalent text.
  func isExactly(_ other: String) -> Bool { utf8.elementsEqual(other.utf8) }
}

extension Dictionary where Key == String {
  /// The value under exactly `key`, and not under a canonically equivalent one.
  func value(exactly key: String) -> Value? {
    guard let index = index(forKey: key), self[index].key.isExactly(key) else { return nil }
    return self[index].value
  }
}

/// Rows by collection, then id, each told apart by its code points.
public struct ReplicaRows: Sendable, Equatable {
  private var collections: [ExactText: [ExactText: Row]] = [:]

  /// No rows.
  public init() {}

  /// The row `id` of `collection`, if it is there. Assigning `nil` removes it.
  public subscript(collection: String, id: String) -> Row? {
    get { collections[ExactText(collection)]?[ExactText(id)] }
    set {
      guard let newValue else {
        collections[ExactText(collection)]?[ExactText(id)] = nil
        return
      }
      collections[ExactText(collection), default: [:]][ExactText(id)] = newValue
    }
  }

  /// A collection's rows, in no particular order.
  public func rows(in collection: String) -> [Row] {
    collections[ExactText(collection)].map { Array($0.values) } ?? []
  }
}

extension ReplicaRows: Codable {
  // Lists rather than objects: a JSON object's keys are read back as `String`s,
  // which would merge two rows whose ids are canonically equivalent.
  private struct Collection: Codable {
    var collection: String
    var rows: [Row]
  }

  public init(from decoder: Decoder) throws {
    for entry in try [Collection](from: decoder) {
      for row in entry.rows { self[entry.collection, row.id] = row }
    }
  }

  public func encode(to encoder: Encoder) throws {
    try collections.map { Collection(collection: $0.key.text, rows: Array($0.value.values)) }.encode(to: encoder)
  }
}
