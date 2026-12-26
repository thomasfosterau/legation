#if canImport(Observation)
  import Foundation
  import Observation

  /// A typed read for SwiftUI: the port of the `useQuery` hook. It holds the
  /// subset's rows, decoded, and re-renders its views on every local change
  /// that alters them (mutation, pull, rebase). Reads are local, so `rows` is
  /// what the replica holds, offline included.
  @MainActor
  @Observable
  public final class LiveQuery<Element: Decodable & Sendable> {
    public private(set) var rows: [Element] = []
    /// Why a row is missing from `rows`: it failed to decode, a schema mismatch
    /// between app and server. The other rows are still there.
    public private(set) var decodeError: String?

    public let subset: Subset
    @ObservationIgnored private var task: Task<Void, Never>?

    public init(_ engine: SyncEngine, _ subset: Subset) {
      self.subset = subset
      task = Task { [weak self] in
        for await rows in await engine.observe(subset) {
          guard let self else { return }
          var failure: String?
          self.rows = rows.compactMap { row in
            do {
              return try JSONCoding.decode(Element.self, from: row.value)
            } catch {
              failure = failure ?? "\(error)"
              return nil
            }
          }
          self.decodeError = failure
        }
      }
    }

    isolated deinit {
      task?.cancel()
    }
  }

  /// The engine's sync status for SwiftUI.
  @MainActor
  @Observable
  public final class LiveStatus {
    public private(set) var status = SyncStatus()
    @ObservationIgnored private var task: Task<Void, Never>?

    public init(_ engine: SyncEngine) {
      task = Task { [weak self] in
        for await status in await engine.statusUpdates() {
          guard let self else { return }
          self.status = status
        }
      }
    }

    isolated deinit {
      task?.cancel()
    }
  }
#endif
