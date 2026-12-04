// swift-tools-version: 6.0
// The SwiftUI todo example: the todo domain over the Swift client, a SwiftUI
// app (Apple platforms) and a command-line client that also runs on Linux.
import PackageDescription

let package = Package(
  name: "SwiftUITodo",
  platforms: [.macOS(.v14), .iOS(.v17)],
  dependencies: [.package(path: "../../clients/swift")],
  targets: [
    .target(name: "TodoDomain", dependencies: [.product(name: "Legation", package: "swift")]),
    .executableTarget(name: "SwiftUITodo", dependencies: ["TodoDomain"]),
    .executableTarget(name: "todo-cli", dependencies: ["TodoDomain"]),
  ]
)
