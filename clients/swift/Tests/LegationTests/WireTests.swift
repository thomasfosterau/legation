import Foundation
import Testing

@testable import Legation

// Lines captured from the stock Node carriers (`RpcServer.layerProtocolHttp`
// / `layerProtocolWebsocket` with `RpcSerialization.layerNdjson`) serving the
// todo domain: what this port must read byte for byte.
@Suite struct WireTests {
  @Test func encodesARequestLineTheServerAccepts() throws {
    let push = PushRequest(
      clientGroupId: "g1",
      mutations: [
        Mutation(
          clientId: "c1", mutationId: 1, mutator: "todo/set",
          args: ["id": "a", "title": "Hi", "done": false, "createdAt": 1], createdAt: 1)
      ], schemaVersion: nil)
    let line = try Rpc.requestLine(id: "1", tag: .push, payload: push)
    #expect(line.last == 0x0A)
    let decoded = try JSONDecoder().decode(JSONValue.self, from: line.dropLast())
    #expect(decoded["_tag"] == "Request")
    #expect(decoded["tag"] == "push")
    #expect(decoded["headers"] == [])
    // Optional fields are omitted, not sent as null.
    #expect(decoded["payload"]?["schemaVersion"] == nil)
    // Integral numbers cross as integers.
    let text = String(decoding: line, as: UTF8.self)
    #expect(text.contains("\"mutationId\":1,") || text.contains("\"mutationId\":1}"))
    #expect(!text.contains("1.0"))
  }

  @Test func decodesAPullSuccess() throws {
    let body = Data(
      #"""
      {"_tag":"Exit","requestId":"2","exit":{"_tag":"Success","value":{"cookie":"cvr-1796371527619-1","patch":[{"_tag":"Clear"},{"_tag":"Put","collection":"todos","id":"a","version":1,"value":{"id":"a","title":"Hi","done":false,"createdAt":1}},{"_tag":"Del","collection":"todos","id":"b"}],"lastMutationIds":{"c1":1},"totals":[1]}}}

      """#.utf8)
    let messages = try Rpc.decodeLines(body)
    guard case .exit("2", .success(let value)) = messages.first else {
      Issue.record("expected a successful Exit, got \(messages)")
      return
    }
    let pull = try JSONCoding.decode(PullResponse.self, from: value)
    #expect(pull.cookie == "cvr-1796371527619-1")
    #expect(
      pull.patch == [
        .clear,
        .put(
          collection: "todos", id: "a", version: 1,
          value: ["id": "a", "title": "Hi", "done": false, "createdAt": 1]),
        .del(collection: "todos", id: "b"),
      ])
    #expect(pull.lastMutationIds == ["c1": 1])
    #expect(pull.totals == [1])
  }

  @Test func decodesTypedFailures() throws {
    let gap = try Rpc.decodeMessage(
      Data(
        #"{"_tag":"Exit","requestId":"5","exit":{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"SyncRpcError","message":"Mutation id gap for client c1: got 3, expected 2"}}]}}"#
          .utf8))
    guard case .exit("5", .failure(.server(let message))) = gap else {
      Issue.record("expected a server failure, got \(gap)")
      return
    }
    #expect(message.contains("gap"))

    let version = try Rpc.decodeMessage(
      Data(
        #"{"_tag":"Exit","requestId":7,"exit":{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"VersionNotSupportedError","schemaVersion":"v1","message":"update"}}]}}"#
          .utf8))
    guard case .exit("7", .failure(.versionNotSupported("v1", "update"))) = version else {
      Issue.record("expected a version rejection, got \(version)")
      return
    }

    let refused = try Rpc.decodeMessage(
      Data(
        #"{"_tag":"Exit","requestId":"4","exit":{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"SyncRejectedError","reason":"Invalid","message":"the sync server refused the request as invalid"}}]}}"#
          .utf8))
    guard case .exit("4", .failure(let rejection)) = refused,
      case .rejected(.invalid, _) = rejection
    else {
      Issue.record("expected an Invalid refusal, got \(refused)")
      return
    }
    #expect(!rejection.isRetryable)
    #expect(SyncError.rejected(.unavailable, message: "").isRetryable)

    let died = try Rpc.decodeMessage(
      Data(
        #"{"_tag":"Exit","requestId":"9","exit":{"_tag":"Failure","cause":[{"_tag":"Die","defect":"Missing key\n  at [\"subscriptions\"][0][\"orderBy\"]"}]}}"#
          .utf8))
    guard case .exit("9", .failure(.protocolViolation(let defect))) = died else {
      Issue.record("expected a violation, got \(died)")
      return
    }
    #expect(defect.contains("orderBy"))
  }

  @Test func readsTheTypedBodyOfAnHTTPError() {
    // The Alchemy room's answers to a refusal and to a version verdict.
    let forbidden = Rpc.httpError(
      body: Data(#"{"_tag":"SyncRejectedError","reason":"Forbidden","error":"not yours"}"#.utf8))
    #expect(forbidden == .rejected(.forbidden, message: "not yours"))
    let version = Rpc.httpError(
      body: Data(#"{"_tag":"VersionNotSupportedError","error":"update","schemaVersion":"v1"}"#.utf8))
    #expect(version == .versionNotSupported(schemaVersion: "v1", message: "update"))
    #expect(Rpc.httpError(body: Data("<html>Bad Gateway</html>".utf8)) == nil)
  }

  @Test func decodesPokeChunksAndPongs() throws {
    let messages = try Rpc.decodeLines(
      Data("{\"_tag\":\"Pong\"}\n{\"_tag\":\"Chunk\",\"requestId\":\"1\",\"values\":[{\"reason\":null}]}\n".utf8))
    #expect(messages.count == 2)
    guard case .chunk("1", let values) = messages[1] else {
      Issue.record("expected a chunk")
      return
    }
    #expect(try JSONCoding.decode(Poke.self, from: values[0]) == Poke(reason: nil))
  }

  @Test func subsetsEncodeEveryRequiredField() throws {
    let subset = Subset(collection: "todos", where: .eq("done", false), orderBy: [OrderBy("createdAt")])
    let encoded = try JSONCoding.encode(subset)
    #expect(
      encoded == [
        "collection": "todos",
        "where": ["_tag": "Compare", "op": "eq", "field": "done", "value": false],
        "orderBy": [["field": "createdAt", "direction": "asc"]],
      ])
    #expect(try JSONCoding.decode(Subset.self, from: encoded) == subset)
    // An empty orderBy is still sent: the server's schema requires the key.
    #expect(try JSONCoding.encode(Subset(collection: "todos"))["orderBy"] == [])
  }
}
