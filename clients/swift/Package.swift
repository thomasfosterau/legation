// swift-tools-version: 6.0
// The Swift client for legation: a native port of the browser client's
// replica, journal, optimistic overlay and sync loop over the stock sync RPCs.
import PackageDescription

let package = Package(
  name: "Legation",
  platforms: [.macOS(.v14), .iOS(.v17), .tvOS(.v17), .watchOS(.v10), .visionOS(.v1)],
  products: [
    .library(name: "Legation", targets: ["Legation"])
  ],
  targets: [
    .target(name: "Legation"),
    .testTarget(name: "LegationTests", dependencies: ["Legation"]),
  ]
)
