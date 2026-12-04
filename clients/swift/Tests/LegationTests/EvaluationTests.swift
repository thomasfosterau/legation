import Testing

@testable import Legation

// Spot checks of the ADR-0028 three-valued semantics and the ADR-0026 order,
// mirroring cases in packages/effect's predicate and subset suites.
@Suite struct EvaluationTests {
  let row: JSONValue = ["id": "a", "n": 2, "s": "b", "done": false, "missing": nil]

  @Test func compareIsUnknownOnNullOrTypeMismatch() {
    #expect(Predicate.eq("n", 2).evaluate(row) == true)
    #expect(Predicate.compare(op: .gt, field: "n", value: 1).evaluate(row) == true)
    #expect(Predicate.eq("missing", 1).evaluate(row) == nil)
    #expect(Predicate.eq("absent", 1).evaluate(row) == nil)
    #expect(Predicate.eq("n", "2").evaluate(row) == nil)
    #expect(Predicate.eq("n", nil).evaluate(row) == nil)
    #expect(Predicate.not(.eq("n", "2")).evaluate(row) == nil)
  }

  @Test func membership() {
    #expect(Predicate.in(field: "n", values: []).evaluate(row) == false)
    #expect(Predicate.notIn(field: "missing", values: []).evaluate(row) == true)
    #expect(Predicate.in(field: "n", values: [1, 2]).evaluate(row) == true)
    #expect(Predicate.in(field: "n", values: [1, nil]).evaluate(row) == nil)
    #expect(Predicate.in(field: "n", values: ["x"]).evaluate(row) == nil)
    #expect(Predicate.notIn(field: "n", values: [1, 3]).evaluate(row) == true)
    #expect(Predicate.in(field: "missing", values: [1]).evaluate(row) == nil)
  }

  @Test func kleeneConnectives() {
    let unknown = Predicate.eq("missing", 1)
    #expect(Predicate.and([unknown, .eq("n", 3)]).evaluate(row) == false)
    #expect(Predicate.and([unknown, .eq("n", 2)]).evaluate(row) == nil)
    #expect(Predicate.or([unknown, .eq("n", 2)]).evaluate(row) == true)
    #expect(Predicate.or([unknown, .eq("n", 3)]).evaluate(row) == nil)
    #expect(Predicate.isNull(field: "missing").evaluate(row) == true)
    #expect(Predicate.isNull(field: "absent", negated: true).evaluate(row) == false)
  }

  @Test func textComparesByCodePoint() {
    // Code-point order puts "Z" (U+005A) before "a" and "é" after "z".
    #expect(Collation.compareText("Z", "a") < 0)
    #expect(Collation.compareText("é", "z") > 0)
    #expect(Collation.compareText("ab", "abc") < 0)
    // Canonically equivalent but different scalars are not equal here.
    #expect(Collation.compareText("e\u{301}", "\u{e9}") != 0)
  }

  @Test func applyOrdersNullsLastThenById() {
    let rows = [
      Row(id: "c", version: 1, value: ["id": "c", "k": 1]),
      Row(id: "b", version: 1, value: ["id": "b"]),
      Row(id: "a", version: 1, value: ["id": "a", "k": 1]),
      Row(id: "d", version: 1, value: ["id": "d", "k": 0]),
    ]
    let ascending = Subset(collection: "t", orderBy: [OrderBy("k")])
    #expect(ascending.apply(to: rows).map(\.id) == ["d", "a", "c", "b"])
    let descending = Subset(collection: "t", orderBy: [OrderBy("k", .desc)])
    #expect(descending.apply(to: rows).map(\.id) == ["b", "a", "c", "d"])
    let window = Subset(collection: "t", orderBy: [OrderBy("k")], limit: 2, cursor: "d")
    #expect(window.apply(to: rows).map(\.id) == ["a", "c"])
  }
}
