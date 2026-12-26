import Foundation

// Local evaluation of subsets over encoded rows: the port of
// `Predicate.evaluate` (three-valued, ADR-0028) and `Subset.apply`
// (filter, sort with the id tie-break, cursor, limit; ADR-0026). The client
// must order and filter exactly as the server does, or windows tear.

/// A row as the replica holds it: id, server version and encoded value.
public struct Row: Codable, Sendable, Hashable {
  public var id: String
  public var version: RowVersion
  public var value: JSONValue

  public init(id: String, version: RowVersion, value: JSONValue) {
    self.id = id
    self.version = version
    self.value = value
  }

  /// Equal when the ids have the same code points, and the rest is equal.
  public static func == (a: Row, b: Row) -> Bool {
    a.id.isExactly(b.id) && a.version == b.version && a.value == b.value
  }
}

enum Collation {
  /// Text compares by Unicode code point (Postgres `COLLATE "C"`), never by
  /// Swift's canonical-equivalence `<`.
  static func compareText(_ a: String, _ b: String) -> Int {
    var left = a.unicodeScalars.makeIterator()
    var right = b.unicodeScalars.makeIterator()
    while true {
      switch (left.next(), right.next()) {
      case (nil, nil): return 0
      case (nil, _): return -1
      case (_, nil): return 1
      case (let x?, let y?):
        if x.value != y.value { return x.value < y.value ? -1 : 1 }
      }
    }
  }

  /// Orders two same-typed literals; `nil` when they are not of one comparable type.
  static func compareLiterals(_ left: JSONValue, _ right: JSONValue) -> Int? {
    switch (left, right) {
    case (.number(let x), .number(let y)): return x < y ? -1 : x > y ? 1 : 0
    case (.string(let x), .string(let y)): return compareText(x, y)
    case (.bool(let x), .bool(let y)): return x == y ? 0 : (x ? 1 : -1)
    default: return nil
    }
  }

  /// JavaScript's `typeof` name, used only to keep the comparator total across types.
  static func typeName(_ value: JSONValue) -> String {
    switch value {
    case .bool: return "boolean"
    case .number: return "number"
    case .string: return "string"
    case .null, .array, .object: return "object"
    }
  }

  /// NULL and absent sort after every value ascending (`NULLS LAST`).
  static func compareValues(_ left: JSONValue?, _ right: JSONValue?) -> Int {
    let leftNull = left == nil || left == .null
    let rightNull = right == nil || right == .null
    if leftNull || rightNull { return leftNull == rightNull ? 0 : (leftNull ? 1 : -1) }
    guard let left, let right else { return 0 }
    if let ordered = compareLiterals(left, right) { return ordered }
    let byType = compareText(typeName(left), typeName(right))
    return byType != 0 ? byType : compareText(JSONCoding.canonical(left), JSONCoding.canonical(right))
  }
}

extension Predicate {
  /// Three-valued evaluation: `true` / `false` are definite, `nil` is unknown (a NULL got involved).
  public func evaluate(_ row: JSONValue) -> Bool? {
    switch self {
    case .true:
      return true
    case .compare(let op, let field, let literal):
      guard let left = row[field], !left.isNull, !literal.isNull,
        let ordered = Collation.compareLiterals(left, literal)
      else { return nil }
      switch op {
      case .eq: return ordered == 0
      case .ne: return ordered != 0
      case .gt: return ordered > 0
      case .gte: return ordered >= 0
      case .lt: return ordered < 0
      case .lte: return ordered <= 0
      }
    case .in(let field, let values):
      return Predicate.membership(row[field], values, onMatch: true)
    case .notIn(let field, let values):
      return Predicate.membership(row[field], values, onMatch: false)
    case .isNull(let field, let negated):
      let null = row[field] == nil || row[field] == .null
      return negated ? !null : null
    case .and(let predicates):
      var unknown = false
      for inner in predicates {
        switch inner.evaluate(row) {
        case false?: return false
        case nil: unknown = true
        case true?: continue
        }
      }
      return unknown ? nil : true
    case .or(let predicates):
      var unknown = false
      for inner in predicates {
        switch inner.evaluate(row) {
        case true?: return true
        case nil: unknown = true
        case false?: continue
        }
      }
      return unknown ? nil : false
    case .not(let inner):
      return inner.evaluate(row).map { !$0 }
    case .exists:
      // Relational: the server already narrowed the rows it sent.
      return true
    }
  }

  /// Whether the row definitely matches (unknown is not a match, as in SQL `WHERE`).
  public func test(_ row: JSONValue) -> Bool { evaluate(row) == true }

  private static func membership(_ left: JSONValue?, _ values: [JSONValue], onMatch: Bool) -> Bool? {
    if values.isEmpty { return !onMatch }
    guard let left, !left.isNull else { return nil }
    if values.contains(where: { Collation.compareLiterals(left, $0) == 0 }) { return onMatch }
    if values.contains(.null) { return nil }
    if !values.contains(where: { Collation.compareLiterals(left, $0) != nil }) { return nil }
    return !onMatch
  }
}

extension Subset {
  /// The total-order comparator: `orderBy` fields, then row id ascending.
  public func areInIncreasingOrder(_ a: Row, _ b: Row) -> Bool {
    for term in orderBy {
      let ordered = Collation.compareValues(a.value[term.field], b.value[term.field])
      if ordered != 0 { return term.direction == .asc ? ordered < 0 : ordered > 0 }
    }
    return Collation.compareText(a.id, b.id) < 0
  }

  /// Filter, sort, then window (cursor, then limit): the reference evaluation.
  public func apply<S: Sequence>(to rows: S) -> [Row] where S.Element == Row {
    var result = rows.filter { self.where.test($0.value) }.sorted(by: areInIncreasingOrder)
    if let cursor, let index = result.firstIndex(where: { $0.id.isExactly(cursor) }) {
      result = Array(result[(index + 1)...])
    }
    if let limit { result = Array(result.prefix(limit)) }
    return result
  }
}
