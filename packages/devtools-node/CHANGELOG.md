# @thomasfosterau/legation-devtools-node

## 0.15.0

### Patch Changes

- Updated dependencies [535a922]
- Updated dependencies [3719396]
- Updated dependencies [8bf5fec]
- Updated dependencies [b72f951]
- Updated dependencies [efc1ddc]
- Updated dependencies [4f7c87d]
- Updated dependencies [39aad24]
- Updated dependencies [e5b66de]
- Updated dependencies [9bcf410]
- Updated dependencies [387a904]
- Updated dependencies [e837225]
- Updated dependencies [e837225]
- Updated dependencies [e994879]
- Updated dependencies [e837225]
- Updated dependencies [69dbdee]
- Updated dependencies [d55c544]
- Updated dependencies [ca6d711]
- Updated dependencies [f998e93]
- Updated dependencies [5b454c9]
- Updated dependencies [7066b46]
- Updated dependencies [88bf73c]
- Updated dependencies [9f422bb]
- Updated dependencies [ce4c86c]
- Updated dependencies [c30143b]
- Updated dependencies [8fca229]
- Updated dependencies [3162a27]
- Updated dependencies [79a9934]
  - @thomasfosterau/legation@0.15.0
  - @thomasfosterau/legation-devtools@0.15.0

## 0.14.0

### Patch Changes

- @thomasfosterau/legation-devtools@0.14.0
  - @thomasfosterau/legation@0.14.0

## 0.13.1

### Patch Changes

- Updated dependencies [371075b]
  - @thomasfosterau/legation@0.13.1
  - @thomasfosterau/legation-devtools@0.13.1

## 0.13.0

### Minor Changes

- 06d6d2e: Options that hold a time now take a `Duration.Input`, like the rest of the public options, and the devtools server checks its counts.

  - **Breaking:** `RoomTransport`'s `maxReconnectDelayMillis: number` is now `maxReconnectDelay?: Duration.Input` (default 10 seconds). Replace `maxReconnectDelayMillis: 1500` with `maxReconnectDelay: "1500 millis"`.
  - `DevtoolsServer`'s `timeout` takes a `Duration.Input` (default 10 seconds). A bare number still reads as milliseconds, and the timeout message formats the duration.
  - `DevtoolsServer.make` dies with an `InvalidOption` defect for a `size` that is not a positive integer or a `keep` that is not a non-negative integer, instead of clamping `0` to `1` and passing `NaN` through.
  - The devtools server advertises its package's own version to MCP clients, not `0.1.0`.

### Patch Changes

- Updated dependencies [693b36b]
- Updated dependencies [71c1398]
- Updated dependencies [a39673c]
- Updated dependencies [7dc196c]
- Updated dependencies [a3dd51c]
- Updated dependencies [18e4ab0]
- Updated dependencies [4932ae1]
- Updated dependencies [05a79a0]
- Updated dependencies [92d3838]
  - @thomasfosterau/legation@0.13.0
  - @thomasfosterau/legation-devtools@0.13.0

## 0.12.0

### Patch Changes

- Updated dependencies [4662aac]
  - @thomasfosterau/legation@0.12.0
  - @thomasfosterau/legation-devtools@0.12.0

## 0.11.0

### Patch Changes

- Updated dependencies [2f522f8]
- Updated dependencies [74ab080]
- Updated dependencies [74ab080]
- Updated dependencies [2f522f8]
- Updated dependencies [2f522f8]
- Updated dependencies [2f522f8]
- Updated dependencies [2f522f8]
- Updated dependencies [74ab080]
  - @thomasfosterau/legation@0.11.0
  - @thomasfosterau/legation-devtools@0.11.0

## 0.10.0

### Patch Changes

- Updated dependencies [61c666d]
- Updated dependencies [c48962d]
- Updated dependencies [95878d7]
  - @thomasfosterau/legation@0.10.0
  - @thomasfosterau/legation-devtools@0.10.0

## 0.1.1

### Patch Changes

- Updated dependencies [9b7c31b]
- Updated dependencies [8b50210]
- Updated dependencies [21f4c3c]
- Updated dependencies [69a3299]
- Updated dependencies [e2d4eb1]
- Updated dependencies [17a2ce1]
- Updated dependencies [f6ce341]
- Updated dependencies [c8ed473]
  - @thomasfosterau/legation@0.9.0
  - @thomasfosterau/legation-devtools@0.3.1

## 0.1.0

### Minor Changes

- e239946: Add tools for coding agents, modelled on Effect UI's devtools MCP server.

  - New package `@thomasfosterau/legation-devtools-node`: `DevtoolsServer`, an MCP server on `127.0.0.1:4775` that also receives `ActivityLog` sessions, and `DevtoolsVite.plugin()`, which starts it in `vite dev` and tells the page where it is. It peers `@effect/platform-node`.
  - `Agent.layer(core, options)` answers the server's live reads from the page and registers the same tools over WebMCP, prefixed `legation_` and marked `debugging`.
  - Read tools: `list_sessions`, `list_entries`, `get_entry`, `get_chain`, `list_mutations`, `list_reads`, `get_rows`, `list_problems`, `wait`. The action tools (`force_pull`, `force_push`, `set_offline`, `mutate`) are served only with `actions: true`. Rows and args are decoded through the app's Schemas, so `Redacted` fields stay hidden.
  - `DevtoolsCore` gains `storedRows(collection)` (a collection's confirmed rows as stored) and `mutate(mutator, args)`, also served over a mirror by `Devtools.hostRequests`. A new `./internal` entry holds the seams the server is built from.

### Patch Changes

- Updated dependencies [d7a527d]
- Updated dependencies [472b26f]
- Updated dependencies [4548832]
- Updated dependencies [8051252]
- Updated dependencies [c956bc5]
- Updated dependencies [e239946]
- Updated dependencies [28ba360]
- Updated dependencies [448f562]
- Updated dependencies [f6b0042]
- Updated dependencies [f6b0042]
- Updated dependencies [02eac96]
- Updated dependencies [d0f6bb6]
- Updated dependencies [60422ea]
- Updated dependencies [f1fa963]
- Updated dependencies [3814a72]
- Updated dependencies [0927918]
- Updated dependencies [ae87b30]
- Updated dependencies [b6a0249]
- Updated dependencies [8e66e67]
- Updated dependencies [8051252]
- Updated dependencies [c956bc5]
- Updated dependencies [80707f0]
- Updated dependencies [02eac96]
- Updated dependencies [38a941f]
- Updated dependencies [02eac96]
- Updated dependencies [e82e933]
- Updated dependencies [d950c7b]
- Updated dependencies [50f0d0b]
- Updated dependencies [7acc6bf]
- Updated dependencies [7acc6bf]
- Updated dependencies [7acc6bf]
- Updated dependencies [c956bc5]
- Updated dependencies [33cf396]
- Updated dependencies [f47b247]
  - @thomasfosterau/legation@0.8.0
  - @thomasfosterau/legation-devtools@0.3.0
