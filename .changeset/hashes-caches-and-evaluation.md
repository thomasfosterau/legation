---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-jsonapi": minor
"@thomasfosterau/legation-devtools": minor
"@thomasfosterau/legation-alchemy-cloudflare": minor
---

Row versions, server caches and attachments hold up against input a client chose.

**When you upgrade:**

- **Every row is sent once more.** `Hash.contentHash` is now 128 bits of SHA-256 instead of 32-bit FNV-1a, for which anyone can find two values with one hash, so a changed row could look unchanged. Backends that version rows by it (JSON:API, and SQL tables with no version column) give every row a new version. No store needs a migration.
- **SQL change log on PostgreSQL:** a collection's count is spread over 16 rows, so pushes to one collection rarely conflict. The table and the positions clients hold keep their format, but servers of the previous version misread the new rows. Stop them before starting this one, or name a new table in `changeLog`.

**Breaking:**

- `Attachment.Ref(type)` decodes only ids of its own type, and `Attachment.Id` and `isId` only `att:{type}:{uuid}`.
- `FanoutTopics.topicForSubset` returns an `Option`: `None` for a window its own literals leave empty, which would otherwise tell a client when rows it may not read are written.
- The `key` of `ReadRegistered`, `ReadHeld` and `ReadReleased` activity entries is `ActivityLog.readKey` of the ledger key, not the key, which holds the read's filter values.
- `Hash.fnv1a` spreads keys over buckets and rooms. Use it where you used `contentHash` to pick a shard, to keep the same shards.

**Fixed:**

- The attachment queue downloads only registered types, refuses a file its type would not accept, stops reading at `maxBytes`, and gives up on a file the device has no room for.
- `MaintainedView` could keep a deleted row, take a short window for a complete one, or go on serving a view it had failed to mark stale. It also stored a window for any group a reader named.
- `ReadThroughCache.row` misses after a change that names its collection but no rows. `HttpCache.Touched` carries those as `anyRowOf`.
- Servers sharing a CVR store no longer use one name for two shared generations.
- An SQLite tombstone on a generated column hides its rows.
- Row ids chosen to share an index bucket no longer double the stored index without end.
- The WebSocket and BroadcastChannel brokers bound what they queue (`capacity`) and drop past it, as the other buses do.
- JSON:API: an included row answers only for the request that brought it, and `loadOne` returns `None` for an id a URL would resolve elsewhere.
- Devtools show a read's filter values only where the collection's Schema says they are not redacted.
