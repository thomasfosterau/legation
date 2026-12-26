import Foundation

/// Makes JSON from the server safe to read. Its strings and nesting come from
/// other users' rows, and a JavaScript client writes two things `JSONDecoder`
/// throws on: a string holding half a surrogate pair, and a value nested past
/// its limit, or past what a small stack holds, which ends the app. One such row must not cost a client the rest of its sync.
enum WireText {
  /// How deep a value may nest before it is dropped. An Apple app's background
  /// threads have 512 KB of stack, and decoding a ``JSONValue`` there overflows it
  /// before 200 levels.
  static let depthLimit = 64

  /// One JSON text, with each unpaired surrogate escape as `\ufffd`, as any
  /// UTF-8 encoder writes it, and each value nested past ``depthLimit`` as `null`.
  static func clean(_ json: Data) -> Data {
    let bytes = [UInt8](json)
    var out: [UInt8] = []
    var copied = 0
    var depth = 0
    var deep = 0
    var inString = false

    func replace(_ range: Range<Int>, with text: StaticString) {
      out.append(contentsOf: bytes[copied..<range.lowerBound])
      text.withUTF8Buffer { out.append(contentsOf: $0) }
      copied = range.upperBound
    }

    var i = 0
    while i < bytes.count {
      let byte = bytes[i]
      if inString {
        if byte == UInt8(ascii: "\\") {
          guard let unit = escapedUnit(bytes, at: i), UTF16.isSurrogate(unit) else {
            i += 2
            continue
          }
          let next = escapedUnit(bytes, at: i + 6)
          let paired = UTF16.isLeadSurrogate(unit) && next.map(UTF16.isTrailSurrogate) == true
          // Inside a value already being dropped there is nothing to repair.
          if !paired && depth <= depthLimit { replace(i..<(i + 6), with: "\\ufffd") }
          i += paired ? 12 : 6
          continue
        }
        if byte == UInt8(ascii: "\"") { inString = false }
      } else {
        switch byte {
        case UInt8(ascii: "\""):
          inString = true
        case UInt8(ascii: "{"), UInt8(ascii: "["):
          depth += 1
          if depth == depthLimit + 1 { deep = i }
        case UInt8(ascii: "}"), UInt8(ascii: "]"):
          if depth == depthLimit + 1 { replace(deep..<(i + 1), with: "null") }
          depth -= 1
        default:
          break
        }
      }
      i += 1
    }
    if copied == 0 { return json }
    out.append(contentsOf: bytes[copied...])
    return Data(out)
  }

  /// The UTF-16 unit a `\uXXXX` escape at `at` names, or `nil` when there is none.
  private static func escapedUnit(_ bytes: [UInt8], at: Int) -> UInt16? {
    guard at + 6 <= bytes.count, bytes[at] == UInt8(ascii: "\\"), bytes[at + 1] == UInt8(ascii: "u") else {
      return nil
    }
    return UInt16(String(decoding: bytes[(at + 2)..<(at + 6)], as: UTF8.self), radix: 16)
  }
}
