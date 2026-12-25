# ADR-0039: Offline attachments, held in the journal until their bytes upload

Date: 2026-12-21
Status: Accepted (the owner chose to build it straight away). Extends [ADR-0008](0008-mutation-log-rebase-with-cvr-patches.md): a mutation is still a named intent replayed on the server, and an attachment is a file it names by id.

## Context

Rows sync as JSON. An app that lets users attach images or documents offline must keep the files' bytes somewhere, upload them, download the ones other clients attached, evict the ones nobody needs, and above all never push a row that names a file which has not uploaded: another client would receive a reference to nothing. Each app would write that queue itself, and its ordering against the journal is the subtle part.

## Decision

- **Metadata syncs as rows; bytes move through storage seams.** A row field holds an attachment id (`Attachment.Ref(type)`), of the fixed form `att:{type}:{uuid}`, so the queue finds references in mutation args and rows without their schemas. Bytes live in the local `KeyValueStore` (IndexedDB in the browser through `@effect/platform-browser`, memory in tests) and in a `RemoteBlobStore` (R2 in the Cloudflare adapter). The core module, `Attachment`, imports only `effect`.
- **States.** Each attachment is `queuedUpload`, `queuedDownload`, `synced`, `queuedDelete`, `archived` or `failed`. The records persist beside the bytes, so a restart resumes queued work.
- **The journal hold.** The push loop takes an optional `pushGate`; with attachments, `Client.make` passes the queue's `gate`, which returns the pending journal up to the first mutation naming an attachment in `queuedUpload` or `failed`. Only that prefix is claimed and pushed. A prefix keeps mutation ids contiguous, so the server's gap check (Backend guarantee 1) still holds, and later mutations wait behind the held one as they would behind a slow push.
- **A permanent upload failure drops the mutation.** A non-transient remote failure, or a transient one past `maxAttempts`, marks the attachment `failed`. A failure no server answered (`unreachable`: the device is offline) is retried without counting, so time offline never drops a write. The next round drops the pending mutations naming it through the journal's own compaction (`dropIfPending`), the path a permanent rejection takes, rebases the rest, and then forgets the record.
- **Downloads follow references.** Each round reconciles the queue with the ids the confirmed rows and the pending journal name: a referenced id not held is queued for download; a held file nothing references becomes `archived`. Archived files are evicted, least recently read first, once they exceed `archivedCacheLimit`. A referenced or pending file is never archived, so never evicted. The id came with a row another user may have written, so an id of an unregistered type is not fetched, and a file larger than its type's `maxBytes` or of another media type is not kept.
- **One round** (`Attachment.round`) reconciles, runs uploads, deletes, downloads and eviction, drops failed mutations and pushes when an upload let held mutations through. `Client.make({ attachments: { queue, interval } })` runs it on an interval in the client's scope; a failed round is logged and retried on the next tick.
- **Files belong to the replica's identity** (ADR-0047). When another identity takes the replica over, unsent uploads and deletes are set aside for their owner and every other file is deleted. `Client.make` passes the queue's `identityScoped` to the engine beside its `gate`; an app that builds the engine itself does the same.

## Consequences

- No wire or storage-layout change to the journal or replica: the hold is a read-side filter on what a push claims.
- A held mutation holds every later one, as the journal is ordered. An app that wants unrelated writes to flow while a large file uploads must put the attachment's mutation last, or upload before mutating.
- The remote store is `Attachment.httpRemote` (PUT, GET and DELETE on `{url}/{id}`; a network failure, 408, 429 or 5xx is transient) and, on Cloudflare, `Attachments.make` in legation-alchemy-cloudflare, a Worker route over an R2 bucket that enforces each type's `maxBytes` and `mediaTypes` and asks the app's `authorize` hook, since an id is readable by anyone who can read a row naming it.
- **A closed tab's uploads finish in the service worker.** `ServiceWorkerHost.start({ backgroundSync, attachments: { queue, store } })` runs a round in the Background Sync flush, after pushing what no upload holds, then pushes what the uploads freed; while an upload is still queued the `sync` event fails, so the browser reschedules it. `BackgroundSync.registerOnPut(queue)` registers the tag on every `put`.
- **Two contexts may hold a queue over one store** (a tab that puts files, the worker that uploads them). Every record is written to the store before a queue's own copy, so the store is the authority: a round reloads the records first, and the gate, `get`, `remove` and `reconcile` look there before acting on an id. The queues share no lock, so the same file may be uploaded twice; the ids make that idempotent.
- Out of scope: image transforms, resumable or multipart uploads, serving attachments through the JSON:API façade.
