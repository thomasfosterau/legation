---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-alchemy-cloudflare": minor
---

Attachments reach a server: `Attachment.httpRemote({ url })` is a `RemoteBlobStore` over `HttpClient` (`PUT`, `GET` and `DELETE` on `{url}/{id}`; a network failure, 408, 429 or 5xx is retried, any other refusal is final, and a 404 on delete is a success), and `Attachment.accepts` is exported. legation-alchemy-cloudflare adds `Attachments.make(bucket, { types, authorize })`, a Worker route that stores the bytes in R2, refusing a file over its type's `maxBytes` (413) or outside its `mediaTypes` (415).
