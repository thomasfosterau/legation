---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-alchemy-cloudflare": minor
"@thomasfosterau/legation-devtools-node": minor
---

Security fixes to the sync tier.

- A streamed patch reaches only a poke stream whose credentials resolve to the identity that pulled. Before, anyone who knew a client group's id could open its poke stream and read its rows. `ServerHandler.pokes` takes the request's options as a second argument: a carrier you wrote must pass its credentials, or its pokes are contentless and clients pull instead. The Cloudflare room does the same per socket.
- Cookies are random and valid only for the client group they were issued to; another group's cookie resets like an unknown one. **Stored format:** a CVR now records its `clientGroupId`. One stored before this release is not used, so each client is reset once, with no loss of pending writes.
- A presence peer's id no longer contains its client group's id, which every co-viewer could read, and only the group that created a peer can change it.
- Shared anonymous pulls keep at most 1,000 conversations and never cache an answer per made-up cookie, so an anonymous caller can't grow the server's memory.
- A mutator or filter field named after an inherited object property (`constructor`) is refused as unknown instead of failing the server.
- `Attachments` serves files with `nosniff` and a sandboxing `Content-Security-Policy`, downloads all but plain text and common raster images, and refuses an oversized `content-length` before reading the body.
- The devtools server's status page refuses a `Host` that isn't loopback.
