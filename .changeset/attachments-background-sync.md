---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-browser": minor
---

Attachment uploads outlive the page. `ServiceWorkerHost.start({ backgroundSync, attachments: { queue, store } })` uploads queued files in the Background Sync flush and pushes the mutations they held, and `BackgroundSync.registerOnPut(queue)` registers the sync tag on each `put`. A flush fails with `UploadsUnfinished` while an upload is still queued, so the browser reschedules it.

Time offline no longer fails an upload: a `RemoteBlobError` marked `unreachable` (no server answered, as `Attachment.httpRemote` reports a network failure) is retried without counting towards `maxAttempts`. Before, an upload failed for good after five rounds offline, and its mutation was dropped. A queue also picks up what another context's queue over the same local store wrote (`Queue.reload`, run at the start of each round).
