---
"@thomasfosterau/legation": minor
---

Offline attachments (ADR-0039). The new `Attachment` module (also the `./Attachment` subpath) declares attachment types and id fields, keeps file bytes and their states in the local `KeyValueStore`, and moves them through a `RemoteBlobStore` (`Attachment.memoryRemote` for tests). `Client.make({ attachments: { queue } })` holds a pending mutation that names a file until the file uploads, drops it when the upload fails for good, downloads the files rows reference and evicts unreferenced ones past `archivedCacheLimit`. `ClientEngine.make` takes a `pushGate` option, the seam the hold uses.
