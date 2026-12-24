---
"@thomasfosterau/legation": minor
"@thomasfosterau/legation-browser": minor
"@thomasfosterau/legation-alchemy-cloudflare": minor
---

Switching users on one device no longer carries anything of the last user over to the next (ADR-0047).

- **Requests in flight.** A pull or push still running when `client.reset` changes the identity is stopped, its answer is dropped, and it runs again as the new user. Before, a late answer could put the last user's rows into the new user's replica.
- **Connections.** `ClientTransport` gains an optional `renew`, which the engine calls on every change of identity. `RpcTransport.fromOrigin` and `RoomTransport` re-dial their sockets, which were still authenticated as the last user. **If you wrote a transport that holds an authenticated connection, implement it**, or build the transport with the new `Transport.renewable`. A wrapper around another transport must forward it.
- **Attachments.** The queue keeps the replica's identity beside its files, and gains `adopt` and `discard`. When someone else signs in, unsent uploads and deletes are set aside until their owner is back, and other files are deleted from the device. Files already stored go to whoever the replica belongs to at the next start. `Client.make({ attachments })` wires this up. **If you build the engine yourself, pass `identityScoped: Attachment.identityScoped(queue)` beside `pushGate`.**
- **`ElectedHost.run` requires `identity`**: an Effect that reads who is signed in now, or `BackgroundSync.identityUnchecked` for an app with no sign-in. A tab opened by one user no longer mirrors another user's tab, and a tab left open since before a sign-in no longer hosts: it reports an `ElectedHost.IdentityChanged` problem and needs a reload. The channel name now ends with the identity (`ElectedHost.channelNameFor`).

The attachment queue's stored records gain an optional `heldFor` field and an `identity` key. Existing records need no migration.
