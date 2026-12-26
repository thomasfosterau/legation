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

/// Why the sync server refused a push, pull or read (packages/effect/src/Errors.ts:
/// `SyncRejectedReason`). Only `Unavailable` is retried; the others are permanent
/// for the request as sent.
public enum SyncRejectedReason: String, Sendable, Equatable {
  case unauthorized = "Unauthorized"
  case forbidden = "Forbidden"
  case invalid = "Invalid"
  case unavailable = "Unavailable"
  case `internal` = "Internal"
}

/// What a sync call can fail with.
public enum SyncError: Error, Sendable, Equatable {
  /// The carrier failed: no connection, a timeout, an HTTP error status.
  case transport(String)
  /// The server answered the call with a `SyncRpcError` (a refused push, a backend failure).
  case server(String)
  /// The server refused the request (`SyncRejectedError`): retry only when the
  /// reason is `Unavailable`; the others fail the same way again.
  case syncRejected(reason: SyncRejectedReason, message: String)
  /// The server refuses this build's `schemaVersion`: the app must update.
  case versionNotSupported(schemaVersion: String?, message: String)
  /// The server's answer did not decode, or the server reported a defect.
  case protocolViolation(String)

  /// Whether retrying this failure can succeed: carrier trouble and an
  /// `Unavailable` refusal may clear; a permanent refusal or a version verdict
  /// will not.
  public var isRetryable: Bool {
    switch self {
    case .transport, .server:
      return true
    case .syncRejected(let reason, _):
      return reason == .unavailable
    case .versionNotSupported, .protocolViolation:
      return false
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
      message = try JSONDecoder().decode(JSONValue.self, from: WireText.clean(data))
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
      let text = error["message"]?.stringValue ?? describe(error)
      switch error["_tag"]?.stringValue {
      case "VersionNotSupportedError":
        return .failure(.versionNotSupported(schemaVersion: error["schemaVersion"]?.stringValue, message: text))
      case "SyncRejectedError":
        let reason = error["reason"]?.stringValue.flatMap(SyncRejectedReason.init(rawValue:)) ?? .internal
        return .failure(.syncRejected(reason: reason, message: text))
      default:
        return .failure(.server(text))
      }
    }
    let first = causes.first
    return .failure(.protocolViolation("\(first?["_tag"]?.stringValue ?? "Failure"): \(describe(first?["defect"]))"))
  }

  /// Decode a non-2xx HTTP body from the room carrier
  /// (packages/alchemy-cloudflare/src/RoomProtocol.ts `ErrorBody`): a typed
  /// `SyncRejectedError` or `VersionNotSupportedError` body as itself, anything
  /// else as carrier trouble.
  static func decodeErrorBody(_ data: Data, statusCode: Int) -> SyncError {
    guard let body = try? JSONDecoder().decode(JSONValue.self, from: WireText.clean(data)) else {
      return .transport("HTTP \(statusCode)")
    }
    let message = body["error"]?.stringValue ?? body["message"]?.stringValue ?? "HTTP \(statusCode)"
    switch body["_tag"]?.stringValue {
    case "SyncRejectedError":
      let reason = body["reason"]?.stringValue.flatMap(SyncRejectedReason.init(rawValue:)) ?? .internal
      return .syncRejected(reason: reason, message: message)
    case "VersionNotSupportedError":
      return .versionNotSupported(schemaVersion: body["schemaVersion"]?.stringValue, message: message)
    default:
      return .transport(message)
    }
  }

  private static func describe(_ value: JSONValue?) -> String {
    if let text = value?.stringValue { return text }
    return value.map { JSONCoding.canonical($0) } ?? "nil"
  }
}
