---
"@thomasfosterau/legation-devtools-node": minor
"@thomasfosterau/legation-alchemy-cloudflare": minor
---

Options that hold a time now take a `Duration.Input`, like the rest of the public options, and the devtools server checks its counts.

- **Breaking:** `RoomTransport`'s `maxReconnectDelayMillis: number` is now `maxReconnectDelay?: Duration.Input` (default 10 seconds). Replace `maxReconnectDelayMillis: 1500` with `maxReconnectDelay: "1500 millis"`.
- `DevtoolsServer`'s `timeout` takes a `Duration.Input` (default 10 seconds). A bare number still reads as milliseconds, and the timeout message formats the duration.
- `DevtoolsServer.make` dies with an `InvalidOption` defect for a `size` that is not a positive integer or a `keep` that is not a non-negative integer, instead of clamping `0` to `1` and passing `NaN` through.
- The devtools server advertises its package's own version to MCP clients, not `0.1.0`.
