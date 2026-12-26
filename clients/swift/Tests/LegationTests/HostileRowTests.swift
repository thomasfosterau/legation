import Foundation
import Testing

@testable import Legation

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif
#if canImport(Glibc)
  import Glibc
#endif

// Rows another user wrote to break this client.
@Suite struct HostileRowTests {
  private func value(_ json: String) throws -> JSONValue {
    let line = #"{"_tag":"Exit","requestId":"1","exit":{"_tag":"Success","value":\#(json)}}"#
    guard case .exit(_, let result) = try Rpc.decodeMessage(Data(line.utf8)) else { return .null }
    return try result.get()
  }

  @Test(arguments: [
    (#"cut \ud83d"#, "cut \u{FFFD}"),
    (#"\udE00 cut"#, "\u{FFFD} cut"),
    (#"\ud83d\ud83d\ude00"#, "\u{FFFD}\u{1F600}"),
    (#"\ud83d\n"#, "\u{FFFD}\n"),
    (#"\ud83d\ude00"#, "\u{1F600}"),
    (#"\\ud83d"#, #"\ud83d"#),
  ])
  func halfASurrogatePairReadsAsTheReplacementCharacter(escaped: String, read: String) throws {
    #expect(try value(#"{"title":"\#(escaped)"}"#)["title"] == .string(read))
  }

  @Test func aValueNestedTooDeepIsDroppedAlone() throws {
    let deep = String(repeating: "[", count: 5_000) + #""]\ud83d""# + String(repeating: "]", count: 5_000)
    let row = try value(#"{"a":\#(deep),"b":1}"#)
    #expect(row["b"] == 1)
    var inner = row["a"]
    while case .array(let items)? = inner { inner = items.first }
    #expect(inner == .null)
    // What was read can be stored.
    #expect(try JSONCoding.decode(JSONValue.self, from: row) == row)
  }

  @Test func theDeepestValueReadFitsABackgroundThreadsStack() async throws {
    let levels = WireText.depthLimit - 5
    let json = String(repeating: #"{"a":"#, count: levels) + "1" + String(repeating: "}", count: levels)
    let fits = await withCheckedContinuation { continuation in
      let thread = Thread {
        let row = try? value(json)
        continuation.resume(returning: row != nil && (try? JSONCoding.decode(JSONValue.self, from: row ?? .null)) == row)
      }
      // As on Apple platforms, with a third of it left for what calls the engine.
      thread.stackSize = 340 * 1024
      thread.start()
    }
    #expect(fits)
  }

  @Test func rowsWhoseIdsAreCanonicallyEquivalentAreTwoRows() async throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("legation-\(UUID().uuidString).json")
    defer { try? FileManager.default.removeItem(at: url) }
    let server = FakeServer()
    let engine = try await SyncEngine(
      transport: PatchTransport(patch: [
        .put(collection: "todos", id: "K", version: 1, value: ["id": "K"]),
        .put(collection: "todos", id: "\u{212A}", version: 1, value: ["id": "\u{212A}"]),
        .put(collection: "todos", id: "a", version: 1, value: ["id": "a"]),
        .del(collection: "todos", id: "\u{212B}"),
      ]), store: FileClientStore(url: url), mutators: [], clientGroupId: "g")
    try await engine.sync()
    #expect(await engine.query(Subset(collection: "todos")).count == 3)
    // A cursor names one of them.
    #expect(await engine.query(Subset(collection: "todos", cursor: "\u{212A}")).isEmpty)
    #expect(await engine.query(Subset(collection: "todos", cursor: "K")).count == 2)

    let reopened = try await SyncEngine(
      transport: server, store: FileClientStore(url: url), mutators: [], clientGroupId: "g")
    #expect(await reopened.query(Subset(collection: "todos")).count == 3)
  }

  #if canImport(Observation)
    @MainActor
    @Test func aRowThatDoesNotDecodeIsLeftOutAlone() async throws {
      let good: JSONValue = ["id": "ok", "title": "t", "done": false, "createdAt": 1]
      let engine = try await SyncEngine(
        transport: PatchTransport(patch: [
          .put(collection: "todos", id: "bad", version: 1, value: ["id": 1]),
          .put(collection: "todos", id: "ok", version: 1, value: good),
        ]), store: MemoryClientStore(), mutators: [], clientGroupId: "g")
      try await engine.sync()
      let live = LiveQuery<Todo>(engine, allTodos)
      for _ in 0..<200 where live.rows.isEmpty { try await Task.sleep(for: .milliseconds(5)) }
      #expect(live.rows.map(\.id) == ["ok"])
      #expect(live.decodeError != nil)
    }
  #endif
}

/// Answers every pull with one patch.
struct PatchTransport: SyncTransport {
  let patch: [PatchOp]
  func push(_ request: PushRequest) async throws -> PushResponse { PushResponse(lastMutationIds: [:]) }
  func pull(_ request: PullRequest) async throws -> PullResponse {
    PullResponse(cookie: "c", patch: patch, lastMutationIds: [:])
  }
  func pokes(clientGroupId: String) -> AsyncThrowingStream<Poke, Error> { AsyncThrowingStream { $0.finish() } }
}

/// A server on the loopback that redirects its first request elsewhere, as one
/// that would collect the request's headers.
final class RedirectingServer: Sendable {
  let port: UInt16
  private let listener: Int32

  init() throws {
    #if canImport(Glibc)
      let descriptor = socket(AF_INET, Int32(SOCK_STREAM.rawValue), 0)
    #else
      let descriptor = socket(AF_INET, SOCK_STREAM, 0)
    #endif
    var address = sockaddr_in()
    address.sin_family = sa_family_t(AF_INET)
    address.sin_addr.s_addr = UInt32(0x7F00_0001).bigEndian
    var size = socklen_t(MemoryLayout<sockaddr_in>.size)
    let ready = withUnsafeMutablePointer(to: &address) { pointer in
      pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        bind(descriptor, $0, size) == 0 && listen(descriptor, 1) == 0 && getsockname(descriptor, $0, &size) == 0
      }
    }
    guard ready else { throw SyncError.transport("no loopback server") }
    listener = descriptor
    port = UInt16(bigEndian: address.sin_port)
    Thread.detachNewThread {
      let client = accept(descriptor, nil, nil)
      var request = [UInt8](repeating: 0, count: 65_536)
      _ = read(client, &request, request.count)
      let answer = Array(
        "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".utf8)
      _ = write(client, answer, answer.count)
      close(client)
    }
  }

  deinit { close(listener) }
}

/// An app that follows no redirect.
final class StayHome: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
  private let lock = NSLock()
  private var count = 0
  var asked: Int { lock.withLock { count } }

  func urlSession(
    _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
  ) {
    lock.withLock { count += 1 }
    completionHandler(nil)
  }
}

@Suite struct PokeStreamTests {
  @Test func theHTTPStreamAsksTheAppsDelegate() async throws {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.connectionProxyDictionary = [:]
    let app = StayHome()
    let server = try RedirectingServer()
    let session = URLSession(configuration: configuration, delegate: app, delegateQueue: nil)
    let origin = try #require(URL(string: "http://127.0.0.1:\(server.port)"))
    let transport = HTTPSyncTransport(origin: origin, pokeCarrier: .httpStream, session: session)
    let stream = Task { for try await _ in transport.pokes(clientGroupId: "g") {} }
    for _ in 0..<200 where app.asked == 0 { try await Task.sleep(for: .milliseconds(5)) }
    stream.cancel()
    _ = await stream.result
    #expect(app.asked == 1)
  }
}
