# ADR-0047: Nothing carries over when the identity changes

Date: 2026-12-24
Status: Accepted. Amended by [ADR-0050](0050-several-accounts-on-one-device.md): a device may hold a replica for each account. Extends the identity boundary (CONTEXT.md, "Identity boundary") and [ADR-0010](0010-service-worker-hosted-client-engine.md) and [ADR-0039](0039-offline-attachments.md).

## Context

A reset cleared the replica and stamped it for the new identity, but four things outlived it on a shared device:

- **Requests in flight.** A pull sent by the last user could answer after the reset, and its rows and cookie went into the next user's replica. A push acknowledged late could do the same with their writes.
- **The connection.** A WebSocket is authenticated by its upgrade request. One opened by the last user stayed open, so the server took the next user's pulls and pushes for theirs.
- **Attachments.** The queue's files and records had no owner, so the last user's files stayed on the device.
- **Other tabs.** `ElectedHost` tabs found each other by client group alone. A tab opened by the next user mirrored the last user's tab, and a tab left waiting could win the election and host as a user who had left.

## Decision

1. **A session is one identity's time in the replica** (`IdentityGate`). A pull, a push, a fallthrough read and an attachment transfer each run in one. A reset ends it: requests are interrupted, answers not yet written are dropped, and the work starts again as the new identity. A write already under way finishes before the reset starts.
2. **A transport can be renewed** (`ClientTransport.renew`). The engine calls it on every change of identity, before anything is sent as the new one. A carrier that authenticates each request needs none; one that authenticates a connection closes it and opens another. `Transport.renewable` gives a renewal to any carrier built in a scope.
3. **What is kept beside the replica changes hands with it** (`identityScoped`: `adopt` and `discard`). The attachment queue keeps the replica's stamp. When another identity takes over, unsent uploads and deletes are set aside until their owner is back, like the journal's quarantine, and every other file is deleted.
4. **An elected tab hosts for the user it started for.** `ElectedHost` takes a required `identity` that reads who is signed in now. Tabs meet on a channel named after their user. A tab reads `identity` again once it holds the lock, and whenever a tab of the group opens, and lets go of the lock when the answer has changed.

## Consequences

- One lock still covers the client group, so two engines never open one store.
- A tab that let go stays a mirror with no host until it is reloaded, and reports `ElectedHost.IdentityChanged`.
- A tab whose user changed keeps hosting until a tab opens for the new user. The server refuses its pushes (ADR-0045).
- An upload interrupted by a reset may have reached the server. It is sent again when its owner is back, under the same id.
- Files stored before the queue kept a stamp go to the identity the replica is stamped with at the next start.
- A custom `ClientTransport` that holds an authenticated connection must implement `renew`.

## Amendment (2026-12-25): what one user leaves behind

- **A reset that fails shuts the engine.** Whose rows and writes the store then holds is not known, so views are empty, mutations fail, and pushes and pulls wait until a reset succeeds. It may be done again for either user: the pull cookie goes before the rows it vouches for, so a replica cleared halfway is sent whole. `SignOut.follow` tries a failed adoption again by itself.
- **A write belongs to the user it was called for.** A mutation or form submission a reset overtakes is refused, not journaled for the next user.
- **`identityEpoch` counts the changes.** What holds a user's input outside the engine compares it: `Paced` drops what it had buffered and the mutation ids it tracked, and `Undo` its history.
- **A host can stop requests** (`guardRequests`). `ServiceWorkerHost` takes a required `identity`, as `ElectedHost` does, and sends nothing while the replica is someone else's. `SignOut.follow` sends nothing while the session is being settled.
- **Cached responses are kept beside the replica.** `CacheApiHttpCache.identityScoped` empties a cache on a reset, and `identityScoped` takes several.
- **A sign-in keeps the signed-out writes unless the app says otherwise.** The person who signs in is usually the one who made them, and losing them is worse. `keepAnonymous: false` makes a sign-in a reset, for browsers that strangers share.

## Amendment (2026-12-27): held input is journaled, not dropped

`Paced` dropped what it was holding at a reset, so the last thing a user typed before signing out was lost. Now `ClientEngine.beforeReset` lets what holds input outside the engine finish first: before a reset ends the identity session, `Paced` journals what it holds, and the reset quarantines it with the rest of that user's writes.

- Each instance stays shut until the reset is over. A call that waited through it fails, as a mutation a reset overtakes does.
- A held write the engine refuses is reported as `Problems.BufferedWriteLost`, naming the mutator and the key but never the args.
- A sign-in that keeps the replica (`Upgrade`) holds nothing up: the input stays where it is and is sent as whoever signed in, like the journal.

## Amendment (2026-12-27): several accounts

With `Accounts` (ADR-0050) a reset moves the engine to another account's replica instead of emptying the one it has. Everything above still holds at each move: requests stop, the connection is renewed, input is journaled for whoever typed it, and what is kept beside the replica changes hands. The last account's replica is locked, which empties it as a reset would, or kept, which leaves it unread and unsent until a switch back.

## Alternatives

- **Hold the reset until requests finish.** A sign-out would wait on the network, or never finish offline.
- **Check the identity in each response.** The server would have to state it, a wire change that native clients must follow, and the connection would still belong to the last user.
- **A lock per identity in `ElectedHost`.** Two tabs could then have the same store open under two identities.
- **An attachment store per identity.** Simple, but it keeps every past user's files on the device.
