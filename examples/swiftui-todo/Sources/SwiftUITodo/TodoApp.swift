#if canImport(SwiftUI)
  import Legation
  import SwiftUI
  import TodoDomain

  /// The SwiftUI todo app: the same reads and writes as the Svelte todo
  /// example, over the Swift engine. Every view reads the local replica, so
  /// the list works offline; writes are optimistic and sync when they can.
  @main
  struct TodoApp: App {
    var body: some Scene {
      WindowGroup("Legation Todos") {
        RootView()
      }
    }
  }

  /// Opens the replica, then shows the list.
  struct RootView: View {
    @State private var model: TodoModel?
    @State private var failure: String?

    var body: some View {
      Group {
        if let model {
          TodoListView(model: model)
        } else if let failure {
          ContentUnavailableView("Couldn't open the replica", systemImage: "externaldrive.badge.xmark", description: Text(failure))
        } else {
          ProgressView()
        }
      }
      .task {
        do {
          let engine = try await Todos.open(store: FileClientStore.applicationSupport(named: "swiftui-todo"))
          await engine.start()
          model = TodoModel(engine: engine)
        } catch {
          failure = "\(error)"
        }
      }
    }
  }

  enum Filter: String, CaseIterable, Identifiable {
    case all = "All", active = "Active", completed = "Completed"
    var id: Self { self }
    var subset: Subset {
      switch self {
      case .all: Todos.all
      case .active: Todos.active
      case .completed: Todos.completed
      }
    }
  }

  /// The app's state: live reads over the engine, and its write intents.
  @MainActor
  @Observable
  final class TodoModel {
    let engine: SyncEngine
    let all: LiveQuery<Todo>
    let active: LiveQuery<Todo>
    let completed: LiveQuery<Todo>
    let status: LiveStatus
    var lastError: String?

    init(engine: SyncEngine) {
      self.engine = engine
      all = LiveQuery(engine, Todos.all)
      active = LiveQuery(engine, Todos.active)
      completed = LiveQuery(engine, Todos.completed)
      status = LiveStatus(engine)
    }

    func rows(_ filter: Filter) -> [Todo] {
      switch filter {
      case .all: all.rows
      case .active: active.rows
      case .completed: completed.rows
      }
    }

    func add(_ title: String) { write { try await $0.mutate(Todos.set, Todo(title: title)) } }

    func toggle(_ todo: Todo) {
      var next = todo
      next.done.toggle()
      write { try await $0.mutate(Todos.set, next) }
    }

    func remove(_ todo: Todo) { write { try await $0.mutate(Todos.remove, RemoveArgs(id: todo.id)) } }

    func clearCompleted() {
      let done = completed.rows
      write { engine in
        for todo in done { try await engine.mutate(Todos.remove, RemoveArgs(id: todo.id)) }
      }
    }

    /// Writes apply locally at once; the engine pushes them in the background.
    private func write(_ body: @escaping @Sendable (SyncEngine) async throws -> Void) {
      let engine = self.engine
      Task {
        do {
          try await body(engine)
        } catch {
          lastError = "\(error)"
        }
      }
    }
  }

  struct TodoListView: View {
    let model: TodoModel
    @State private var filter: Filter = .all
    @State private var draft = ""

    var body: some View {
      NavigationStack {
        List {
          Section {
            TextField("What needs doing?", text: $draft)
              .onSubmit {
                let title = draft.trimmingCharacters(in: .whitespaces)
                guard !title.isEmpty else { return }
                model.add(title)
                draft = ""
              }
          }
          Section {
            ForEach(model.rows(filter)) { todo in
              TodoRow(todo: todo, toggle: { model.toggle(todo) })
                .swipeActions { Button("Delete", role: .destructive) { model.remove(todo) } }
                .contextMenu { Button("Delete", role: .destructive) { model.remove(todo) } }
            }
          } footer: {
            Text("\(model.active.rows.count) active")
          }
        }
        .navigationTitle("Todos")
        .toolbar {
          ToolbarItem(placement: .principal) {
            Picker("Filter", selection: $filter) {
              ForEach(Filter.allCases) { Text($0.rawValue).tag($0) }
            }
            .pickerStyle(.segmented)
          }
          ToolbarItem(placement: .primaryAction) {
            Button("Clear completed") { model.clearCompleted() }
              .disabled(model.completed.rows.isEmpty)
          }
        }
        .safeAreaInset(edge: .bottom) { SyncBar(status: model.status.status, error: model.lastError) }
      }
    }
  }

  struct TodoRow: View {
    let todo: Todo
    let toggle: () -> Void

    var body: some View {
      Button(action: toggle) {
        HStack {
          Image(systemName: todo.done ? "checkmark.circle.fill" : "circle")
            .foregroundStyle(todo.done ? Color.accentColor : Color.secondary)
          Text(todo.title)
            .strikethrough(todo.done)
            .foregroundStyle(todo.done ? Color.secondary : Color.primary)
        }
      }
      .buttonStyle(.plain)
    }
  }

  /// The connection and journal at a glance.
  struct SyncBar: View {
    let status: SyncStatus
    let error: String?

    var body: some View {
      HStack(spacing: 8) {
        Circle()
          .fill(status.updateNeeded ? .red : status.live ? .green : status.connected ? .yellow : .gray)
          .frame(width: 8, height: 8)
        Text(label).font(.footnote)
        Spacer()
        if status.pending > 0 { Text("\(status.pending) pending").font(.footnote.monospacedDigit()) }
      }
      .padding(.horizontal)
      .padding(.vertical, 6)
      .background(.bar)
    }

    private var label: String {
      if status.updateNeeded { return "Update the app to keep syncing" }
      if let error { return error }
      if status.live { return "Live" }
      if status.connected { return "Synced" }
      if let lastError = status.lastError { return "Offline: \(lastError)" }
      return "Connecting…"
    }
  }
#else
  import Foundation

  /// SwiftUI exists only on Apple platforms; `todo-cli` is the same client here.
  @main
  enum TodoApp {
    static func main() {
      FileHandle.standardError.write(Data("SwiftUITodo needs SwiftUI (macOS or iOS); try `swift run todo-cli`.\n".utf8))
      exit(1)
    }
  }
#endif
