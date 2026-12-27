import Foundation

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

/// The carrier seam (packages/effect/src/Transport.ts): anything that can move
/// push, pull and poke messages. Sync is correct over pull alone; pokes only
/// make it prompt.
public protocol SyncTransport: Sendable {
  func push(_ request: PushRequest) async throws -> PushResponse
  func pull(_ request: PullRequest) async throws -> PullResponse
  /// "Pull soon" hints for a client group. A carrier that can tell when the
  /// stream opens yields ``Poke/connected`` first (a reconnect may have missed
  /// pokes, so the engine pulls on it); the HTTP carrier can't, since the
  /// server sends no headers before its first poke. The stream ends or fails
  /// when the carrier drops; the engine reconnects.
  func pokes(clientGroupId: String) -> AsyncThrowingStream<Poke, Error>
}

/// The standard remote transport, like `RpcTransport.fromOrigin`: push and
/// pull as NDJSON over HTTP POST (`/sync`), pokes over the WebSocket carrier
/// (`/sync-ws`) or, where URLSession has no WebSockets, a streamed POST. Both are the stock `effect/rpc` carriers a legation server
/// mounts; nothing server-side is Swift-specific.
public struct HTTPSyncTransport: SyncTransport {
  public var origin: URL
  public var httpPath: String
  public var wsPath: String
  /// Sent on every request and on the WebSocket upgrade: the credentials the
  /// server's `IdentityResolver` reads (ADR-0035), e.g. `Authorization`.
  public var headers: [String: String]
  public var requestTimeout: TimeInterval
  public var pokeCarrier: PokeCarrier
  private let session: URLSession

  public init(
    origin: URL, httpPath: String = "/sync", wsPath: String = "/sync-ws",
    headers: [String: String] = [:], requestTimeout: TimeInterval = 30,
    pokeCarrier: PokeCarrier = .platformDefault, session: URLSession = .shared
  ) {
    self.origin = origin
    self.httpPath = httpPath
    self.wsPath = wsPath
    self.headers = headers
    self.requestTimeout = requestTimeout
    self.pokeCarrier = pokeCarrier
    self.session = session
  }

  public func push(_ request: PushRequest) async throws -> PushResponse {
    try await call(.push, request, as: PushResponse.self)
  }

  public func pull(_ request: PullRequest) async throws -> PullResponse {
    try await call(.pull, request, as: PullResponse.self)
  }

  private func call<Payload: Encodable, Response: Decodable>(
    _ tag: RpcTag, _ payload: Payload, as type: Response.Type
  ) async throws -> Response {
    let id = UUID().uuidString
    var request = URLRequest(url: origin.appendingPathComponent(httpPath), timeoutInterval: requestTimeout)
    request.httpMethod = "POST"
    request.setValue("application/ndjson", forHTTPHeaderField: "Content-Type")
    for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
    request.httpBody = try Rpc.requestLine(id: id, tag: tag, payload: payload)

    let data: Data
    let response: URLResponse
    do {
      (data, response) = try await session.data(for: request)
    } catch {
      throw SyncError.transport("\(tag.rawValue): \(error.localizedDescription)")
    }
    if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
      // The room carrier answers a refusal with a typed body (RoomProtocol.ErrorBody):
      // decode it so a SyncRejectedError keeps its reason and a version verdict
      // reaches the update-needed path, instead of collapsing into a generic transport error.
      throw Rpc.decodeErrorBody(data, statusCode: http.statusCode)
    }
    for message in try Rpc.decodeLines(data) {
      switch message {
      case .exit(id, let result):
        do {
          return try JSONCoding.decode(Response.self, from: result.get())
        } catch let error as SyncError {
          throw error
        } catch {
          throw SyncError.protocolViolation("\(tag.rawValue) answer did not decode: \(error)")
        }
      case .defect(let defect):
        throw SyncError.protocolViolation("\(tag.rawValue): server defect \(defect)")
      default:
        continue
      }
    }
    throw SyncError.protocolViolation("\(tag.rawValue): no Exit for request \(id)")
  }

  public func pokes(clientGroupId: String) -> AsyncThrowingStream<Poke, Error> {
    switch pokeCarrier {
    case .webSocket: return webSocketPokes(clientGroupId: clientGroupId)
    case .httpStream: return httpStreamPokes(clientGroupId: clientGroupId)
    }
  }

  /// The poke stream over the WebSocket carrier, acknowledging each chunk.
  func webSocketPokes(clientGroupId: String) -> AsyncThrowingStream<Poke, Error> {
    var components = URLComponents(url: origin.appendingPathComponent(wsPath), resolvingAgainstBaseURL: false)
    components?.scheme = origin.scheme == "https" ? "wss" : "ws"
    let headers = self.headers
    let session = self.session
    return AsyncThrowingStream { continuation in
      guard let url = components?.url else {
        continuation.finish(throwing: SyncError.transport("pokes: bad WebSocket URL"))
        return
      }
      var request = URLRequest(url: url)
      for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
      let socket = session.webSocketTask(with: request)
      let task = Task {
        do {
          try await PokeSocket(socket: socket).run(clientGroupId: clientGroupId) { continuation.yield($0) }
          continuation.finish()
        } catch {
          continuation.finish(throwing: error)
        }
      }
      continuation.onTermination = { _ in
        task.cancel()
        socket.cancel(with: .goingAway, reason: nil)
      }
    }
  }

  /// The poke stream over the HTTP carrier: one long POST whose chunked
  /// NDJSON response carries a `Chunk` per poke. No acks on this carrier.
  func httpStreamPokes(clientGroupId: String) -> AsyncThrowingStream<Poke, Error> {
    struct Payload: Encodable { let clientGroupId: String }
    let id = UUID().uuidString
    var request = URLRequest(url: origin.appendingPathComponent(httpPath))
    request.httpMethod = "POST"
    // An idle poke stream is normal; a stalled one reconnects after this.
    request.timeoutInterval = 3600
    request.setValue("application/ndjson", forHTTPHeaderField: "Content-Type")
    for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
    request.httpBody = try? Rpc.requestLine(id: id, tag: .pokes, payload: Payload(clientGroupId: clientGroupId))
    let session = self.session
    return AsyncThrowingStream { continuation in
      // The app's session delegate still decides whom to trust and where to follow.
      let delegate = PokeStreamDelegate(requestId: id, continuation: continuation, app: session)
      #if canImport(FoundationNetworking)
        // Foundation on Linux ignores the delegate of a task that has no completion
        // handler, so the stream has a session of its own and asks the app's delegate.
        let streaming = URLSession(
          configuration: session.configuration, delegate: delegate, delegateQueue: session.delegateQueue)
        let task = streaming.dataTask(with: request)
        continuation.onTermination = { _ in
          task.cancel()
          streaming.invalidateAndCancel()
        }
      #else
        let task = session.dataTask(with: request)
        task.delegate = delegate
        continuation.onTermination = { _ in task.cancel() }
      #endif
      task.resume()
    }
  }
}

/// Which carrier the poke stream uses.
public enum PokeCarrier: Sendable {
  /// The live WebSocket carrier, as browsers use (`/sync-ws`).
  case webSocket
  /// A streamed HTTP POST on the fallback carrier (`/sync`): for platforms
  /// whose URLSession has no WebSockets (Linux, where libcurl is built without them).
  case httpStream

  /// WebSockets where URLSession supports them, else the HTTP stream.
  public static var platformDefault: PokeCarrier {
    #if canImport(FoundationNetworking)
      return .httpStream
    #else
      return .webSocket
    #endif
  }
}

/// Feeds a streamed NDJSON response into a poke stream, line by line.
private final class PokeStreamDelegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
  private let requestId: String
  private let continuation: AsyncThrowingStream<Poke, Error>.Continuation
  private let lock = NSLock()
  private var buffer = Data()
  private var finished = false
  private let app: URLSession

  init(requestId: String, continuation: AsyncThrowingStream<Poke, Error>.Continuation, app: URLSession) {
    self.app = app
    self.requestId = requestId
    self.continuation = continuation
  }

  func urlSession(
    _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
    completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void
  ) {
    if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
      finish(throwing: SyncError.transport("pokes: HTTP \(http.statusCode)"))
      completionHandler(.cancel)
      return
    }
    completionHandler(.allow)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    lock.lock()
    buffer.append(data)
    var lines: [Data] = []
    while let newline = buffer.firstIndex(of: 0x0A) {
      lines.append(Data(buffer[buffer.startIndex..<newline]))
      buffer = Data(buffer[buffer.index(after: newline)...])
    }
    lock.unlock()
    for line in lines where !line.isEmpty {
      do {
        switch try Rpc.decodeMessage(line) {
        case .chunk(requestId, let values):
          for value in values { continuation.yield((try? JSONCoding.decode(Poke.self, from: value)) ?? Poke()) }
        case .exit(requestId, .success):
          finish(throwing: nil)
        case .exit(requestId, .failure(let error)):
          finish(throwing: error)
        case .defect(let defect):
          finish(throwing: SyncError.protocolViolation("pokes: server defect \(defect)"))
        default:
          continue
        }
      } catch {
        finish(throwing: error)
      }
    }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    finish(throwing: error.map { SyncError.transport("pokes: \($0.localizedDescription)") })
  }

  #if canImport(FoundationNetworking)
    // Apple's Foundation asks the session's delegate whatever a task's own does not implement.
    func urlSession(
      _ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
      completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
      guard let rules = app.delegate as? URLSessionTaskDelegate else {
        return completionHandler(.performDefaultHandling, nil)
      }
      rules.urlSession(app, task: task, didReceive: challenge, completionHandler: completionHandler)
    }

    func urlSession(
      _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
      newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
      guard let rules = app.delegate as? URLSessionTaskDelegate else { return completionHandler(request) }
      rules.urlSession(
        app, task: task, willPerformHTTPRedirection: response, newRequest: request,
        completionHandler: completionHandler)
    }
  #endif

  private func finish(throwing error: Error?) {
    lock.lock()
    defer { lock.unlock() }
    guard !finished else { return }
    finished = true
    continuation.finish(throwing: error)
  }
}

/// One `pokes` stream over a WebSocket: subscribe, acknowledge each chunk
/// (the server waits for an `Ack` before sending the next), ping to keep the
/// connection honest.
private struct PokeSocket: @unchecked Sendable {
  let socket: URLSessionWebSocketTask

  func run(clientGroupId: String, onPoke: @Sendable (Poke) -> Void) async throws {
    struct Payload: Encodable { let clientGroupId: String }
    let id = UUID().uuidString
    socket.resume()
    try await send(Rpc.requestLine(id: id, tag: .pokes, payload: Payload(clientGroupId: clientGroupId)))
    onPoke(.connected)

    let pinger = Task { [socket] in
      while !Task.isCancelled {
        try? await Task.sleep(nanoseconds: 5_000_000_000)
        try? await socket.send(.string(String(decoding: Rpc.pingLine, as: UTF8.self)))
      }
    }
    defer { pinger.cancel() }

    while !Task.isCancelled {
      let frame: Data
      do {
        switch try await socket.receive() {
        case .string(let text): frame = Data(text.utf8)
        case .data(let data): frame = data
        @unknown default: continue
        }
      } catch {
        throw SyncError.transport("pokes: \(error.localizedDescription)")
      }
      for message in try Rpc.decodeLines(frame) {
        switch message {
        case .chunk(id, let values):
          for value in values { onPoke((try? JSONCoding.decode(Poke.self, from: value)) ?? Poke()) }
          try await send(Rpc.ackLine(requestId: id))
        case .exit(id, .success):
          return
        case .exit(id, .failure(let error)):
          throw error
        case .defect(let defect):
          throw SyncError.protocolViolation("pokes: server defect \(defect)")
        default:
          continue
        }
      }
    }
  }

  private func send(_ line: Data) async throws {
    try await socket.send(.string(String(decoding: line, as: UTF8.self)))
  }
}
