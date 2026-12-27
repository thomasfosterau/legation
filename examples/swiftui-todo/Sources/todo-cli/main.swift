import Foundation
import Legation
import TodoDomain

// A command-line todo client over the same engine as the SwiftUI app, so
// the sync path can be exercised where SwiftUI isn't available (Linux).
// Its replica persists in a JSON file, so writes made offline survive and
// push on the next run that reaches the server.
//
//   todo-cli list | add <title> | toggle <id> | remove <id> | watch | pending
//
// Environment: LEGATION_SYNC_ORIGIN (default http://127.0.0.1:8787),
// TODO_STORE (default ./todo-replica.json).

/// Print one line. Titles and ids come from other users, and a terminal obeys the
/// escape sequences in them, so control characters print as U+FFFD.
func say(_ line: String) {
  let shown = String(
    String.UnicodeScalarView(
      line.unicodeScalars.map { $0.properties.generalCategory == .control ? "\u{FFFD}" : $0 }))
  FileHandle.standardOutput.write(Data((shown + "\n").utf8))
}

func render(_ rows: [Row]) {
  for row in rows {
    guard let todo = try? JSONCoding.decode(Todo.self, from: row.value) else { continue }
    let confirmed = row.version == .null ? " (pending)" : ""
    say("\(todo.done ? "[x]" : "[ ]") \(todo.title)  \(todo.id.prefix(8))\(confirmed)")
  }
}

/// A row by full id or unique id prefix, as `list` prints them.
func find(_ engine: SyncEngine, _ prefix: String) async throws -> Todo {
  let matches = await engine.query(Todos.all).filter { $0.id.hasPrefix(prefix) }
  guard matches.count == 1, let todo = try? JSONCoding.decode(Todo.self, from: matches[0].value) else {
    throw CLIError("no single todo matches \(prefix)")
  }
  return todo
}

struct CLIError: Error, CustomStringConvertible {
  let description: String
  init(_ description: String) { self.description = description }
}

/// Push and pull once; report rather than fail when the server is unreachable.
func syncOnce(_ engine: SyncEngine) async {
  do {
    try await engine.sync()
  } catch {
    say("offline (\(error)); \(await engine.pendingMutations.count) mutation(s) kept in the journal")
  }
}

let arguments = Array(CommandLine.arguments.dropFirst())
let storePath = ProcessInfo.processInfo.environment["TODO_STORE"] ?? "todo-replica.json"
let engine = try await Todos.open(store: FileClientStore(url: URL(fileURLWithPath: storePath)))

do {
  switch (arguments.first, arguments.dropFirst().joined(separator: " ")) {
  case ("add", let title) where !title.isEmpty:
    try await engine.mutate(Todos.set, Todo(title: title))
    await syncOnce(engine)
    render(await engine.query(Todos.all))
  case ("toggle", let id) where !id.isEmpty:
    var todo = try await find(engine, id)
    todo.done.toggle()
    try await engine.mutate(Todos.set, todo)
    await syncOnce(engine)
    render(await engine.query(Todos.all))
  case ("remove", let id) where !id.isEmpty:
    try await engine.mutate(Todos.remove, RemoveArgs(id: try await find(engine, id).id))
    await syncOnce(engine)
    render(await engine.query(Todos.all))
  case ("pending", _):
    for mutation in await engine.pendingMutations {
      say("#\(mutation.mutationId) \(mutation.mutator) \(JSONCoding.canonical(mutation.args))")
    }
  case ("watch", _):
    // Live: pokes trigger pulls, and every change re-renders.
    await engine.start()
    for await rows in await engine.observe(Todos.all) {
      say("— \(rows.count) todo(s), \(await engine.currentStatus.pending) pending")
      render(rows)
    }
  case ("list", _), (nil, _):
    await syncOnce(engine)
    render(await engine.query(Todos.all))
  default:
    say("usage: todo-cli list | add <title> | toggle <id> | remove <id> | watch | pending")
    exit(2)
  }
} catch {
  say("error: \(error)")
  exit(1)
}
