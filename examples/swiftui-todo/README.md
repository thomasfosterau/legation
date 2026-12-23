# legation · SwiftUI todo (prototype)

The todo example as a native Apple app, over the Swift client in [`clients/swift`](../../clients/swift). Same domain as the [Svelte todo](../todo): a `todos` collection, the `todo/set` / `todo/remove` mutations, an all / active / completed filter, and an active count. It syncs against a real legation server rather than an in-page one.

## What it shows

- **Optimistic writes**: add, toggle, delete and clear-completed update the list at once; the footer bar counts the journal's pending mutations.
- **Offline first**: the replica (confirmed rows, cookie, journal) persists in Application Support. Quit offline, relaunch, and the list and pending writes are still there; they push when the server is reachable.
- **Live reads**: each filter is a `LiveQuery<Todo>` over a `Subset`, re-rendered on every local change; the server's pokes trigger pulls, so another client's edit appears without a refresh.
- **Rebase**: a pull that changes a row you have a pending edit on shows the server's row with your edit replayed on top until the server confirms it.

## Run

Start the shared native todo server from the repository root (`examples/native-server`, port 8787), then:

```sh
cd examples/swiftui-todo
swift run SwiftUITodo          # macOS: opens the window
swift run todo-cli watch       # any platform, Linux included: a live terminal view
swift run todo-cli add "buy milk"
swift run todo-cli list | toggle <id> | remove <id> | pending
```

Set `LEGATION_SYNC_ORIGIN` to point elsewhere. For iOS, open `Package.swift` in Xcode and run the `SwiftUITodo` scheme on a simulator; the simulator reaches the Mac's `127.0.0.1`. A device needs the server's LAN address and, for plain HTTP, an App Transport Security exception.

`todo-cli` keeps its replica in `./todo-replica.json` (or `TODO_STORE`), so two stores are two clients: run `watch` with one and `add` with another to see a poke-driven update.

## Layout

- `Sources/TodoDomain`: the `Todo` row, the two mutators and the three reads, shared by both executables.
- `Sources/SwiftUITodo`: the app (`TodoModel` holds the live reads and the write intents).
- `Sources/todo-cli`: the command-line client.
