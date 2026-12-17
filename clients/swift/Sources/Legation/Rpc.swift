import Foundation

// The effect/rpc NDJSON framing the stock sync carriers speak
// (`RpcSerialization.layerNdjson`; packages/effect/src/RpcTransport.ts). One
// JSON object per line in both directions:
//
//   client → server  {"_tag":"Request","id":"…","tag":"push"|"pull"|"read"|"pokes","payload":…,"headers":[]}
//                    {"_tag":"Ack","requestId":"…"}   after each stream Chunk (WebSocket only)
//                    {"_tag":"Ping"}                  keep-alive (WebSocket only); answered with Pong
//   server → client  {"_tag":"Exit","requestId":"…","exit":{"_tag":"Success","value":…}}
//                    {"_tag":"Exit","requestId":"…","exit":{"_tag":"Failure","cause":[{"_tag":"Fail","error":…}]}}
//                    {"_tag":"Chunk","requestId":"…","values":[…]}   a stream's elements (pokes)
//                    {"_tag":"Pong"} | {"_tag":"Defect","defect":…}

/// What a sync call can fail with.
public enum SyncError: Error, Sendable, Equatable {
  /// The carrier failed: no connection, a timeout, an HTTP error status.
  case transport(String)
  /// The server answered the call with a `SyncRpcError` (a refused push, a backend failure).
  case server(String)
  /// The server refused the request (`SyncRejectedError`). Only
  /// ``SyncRejectionReason/unavailable`` is worth retrying; the others fail
  /// the same way again.
  case rejected(SyncRejectionReason, message: String)
  /// The server refuses this build's `schemaVersion`: the app must update.
  case versionNotSupported(schemaVersion: String?, message: String)
  /// The server's answer did not decode, or the server reported a defect.
  case protocolViolation(String)
}

/// Why the server refused a request (`SyncRejectedReason` in `Errors.ts`).
public enum SyncRejectionReason: String, Sendable, Equatable {
  case unauthorized = "Unauthorized"
  case forbidden = "Forbidden"
  case invalid = "Invalid"
  case unavailable = "Unavailable"
  case `internal` = "Internal"
}

extension SyncError {
  /// Whether the sync loop retries it: everything but a version verdict and
  /// a refusal whose reason isn't ``SyncRejectionReason/unavailable``.
  public var isRetryable: Bool {
    switch self {
    case .transport, .server, .protocolViolation: return true
    case .rejected(let reason, _): return reason == .unavailable
    case .versionNotSupported: return false
    }
  }
}

/// The sync RPCs' names.
enum RpcTag: String { case push, pull, read, pokes }

enum Rpc {
  private struct Request<Payload: Encodable>: Encodable {
    let _tag = "Request"
    let id: String
    let tag: String
    let payload: Payload
    let headers: [[String]]
  }

  private struct Control: Encodable {
    let _tag: String
    let requestId: String?
  }

  /// One request line, newline-terminated. Credentials travel as HTTP headers
  /// on the carrier, so the RPC-level `headers` stay empty.
  static func requestLine<Payload: Encodable>(id: String, tag: RpcTag, payload: Payload) throws -> Data {
    var data = try JSONEncoder().encode(Request(id: id, tag: tag.rawValue, payload: payload, headers: []))
    data.append(0x0A)
    return data
  }

  static func ackLine(requestId: String) -> Data {
    var data = (try? JSONEncoder().encode(Control(_tag: "Ack", requestId: requestId))) ?? Data()
    data.append(0x0A)
    return data
  }

  static let pingLine = Data("{\"_tag\":\"Ping\"}\n".utf8)

  /// A message from the server.
  enum ServerMessage: Sendable {
    case exit(requestId: String, Result<JSONValue, SyncError>)
    case chunk(requestId: String, values: [JSONValue])
    case pong
    case defect(String)
    case other(String)
  }

  /// Split an NDJSON body into decoded messages.
  static func decodeLines(_ data: Data) throws -> [ServerMessage] {
    try data.split(separator: 0x0A).compactMap { line in
      let trimmed = line.drop(while: { $0 == 0x20 || $0 == 0x0D })
      guard !trimmed.isEmpty else { return nil }
      return try decodeMessage(Data(trimmed))
    }
  }

  static func decodeMessage(_ data: Data) throws -> ServerMessage {
    let message: JSONValue
    do {
      message = try JSONDecoder().decode(JSONValue.self, from: data)
    } catch {
      throw SyncError.protocolViolation("undecodable RPC line: \(error)")
    }
    let requestId = requestIdString(message["requestId"])
    switch message["_tag"]?.stringValue {
    case "Exit":
      guard let requestId, let exit = message["exit"] else {
        throw SyncError.protocolViolation("Exit without requestId or exit")
      }
      return .exit(requestId: requestId, decodeExit(exit))
    case "Chunk":
      guard let requestId, case .array(let values)? = message["values"] else {
        throw SyncError.protocolViolation("Chunk without requestId or values")
      }
      return .chunk(requestId: requestId, values: values)
    case "Pong":
      return .pong
    case "Defect":
      return .defect(describe(message["defect"]))
    case let tag:
      return .other(tag ?? "untagged")
    }
  }

  /// Request ids are strings or numbers on the wire; both compare as text here.
  private static func requestIdString(_ value: JSONValue?) -> String? {
    switch value {
    case .string(let id)?: return id
    case .number(let id)?: return String(Int64(id))
    default: return nil
    }
  }

  private static func decodeExit(_ exit: JSONValue) -> Result<JSONValue, SyncError> {
    if exit["_tag"]?.stringValue == "Success" { return .success(exit["value"] ?? .null) }
    guard case .array(let causes)? = exit["cause"] else {
      return .failure(.protocolViolation("Failure without cause"))
    }
    // The first typed failure wins; a defect or interruption is a violation.
    for cause in causes where cause["_tag"]?.stringValue == "Fail" {
      let error = cause["error"] ?? .null
      let message = error["message"]?.stringValue
      return .failure(typedError(error, message: message) ?? .server(message ?? describe(error)))
    }
    let first = causes.first
    return .failure(.protocolViolation("\(first?["_tag"]?.stringValue ?? "Failure"): \(describe(first?["defect"]))"))
  }

  /// A typed refusal: an RPC failure's `error`, or the JSON body a carrier
  /// answers with a non-2xx status (`{"_tag":…,"reason":…,"error":"…"}`).
  static func typedError(_ error: JSONValue, message: String?) -> SyncError? {
    let text = message ?? describe(error)
    switch error["_tag"]?.stringValue {
    case "VersionNotSupportedError":
      return .versionNotSupported(schemaVersion: error["schemaVersion"]?.stringValue, message: text)
    case "SyncRejectedError":
      // An unknown reason from a newer server is treated as permanent.
      let reason = error["reason"]?.stringValue.flatMap(SyncRejectionReason.init(rawValue:)) ?? .internal
      return .rejected(reason, message: text)
    default:
      return nil
    }
  }

  /// The typed error in a non-2xx answer's body, if it carries one: the
  /// Alchemy room answers a refusal with 400, 401, 403, 500 or 503 and a
  /// `SyncRejectedError` body, and a version verdict with 409.
  static func httpError(body: Data) -> SyncError? {
    guard let value = try? JSONDecoder().decode(JSONValue.self, from: body) else { return nil }
    return typedError(value, message: value["error"]?.stringValue ?? value["message"]?.stringValue)
  }

  private static func describe(_ value: JSONValue?) -> String {
    if let text = value?.stringValue { return text }
    return value.map { JSONCoding.canonical($0) } ?? "nil"
  }
}
