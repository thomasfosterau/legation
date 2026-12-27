# ADR-0050: Several accounts on one device, and a lock for the ones signed out

Date: 2026-12-26
Status: Accepted, and built (see the amendments). Amends [ADR-0047](0047-one-identity-per-session.md) (every change of identity is a reset), [ADR-0038](0038-local-only-collections.md) (local rows are dropped on one) and [ADR-0032](0032-shared-anonymous-cvrs.md) (a signed-in client leaves shared pulls).

## Context

A replica belongs to one identity, and any change of identity but a first sign-in resets it. That rule supposes that a change of account is a change of person. Three needs do not fit it:

- **One person, several accounts.** Moving between a personal and a work account should not cost either its offline data. `IndexedDbClientStore.layerNamespaced` keeps a replica per identity, but only for an app that builds a new `Client` for each: `Client.reset` still empties the one it has.
- **Public content.** Each account keeps its own copy of rows that everyone may read.
- **Unsent work.** The journal is quarantined, but in plain text. Local rows, and the input `Paced` is still holding, are dropped.

## Principle: the app decides

Apps trade performance against privacy differently, so Legation supplies the mechanism and the app makes the choice:

| The app decides                                         | If it says nothing                        |
| ------------------------------------------------------- | ----------------------------------------- |
| whether a sign-in locks the last account or keeps it    | it can't: the argument is required        |
| how much a locked account keeps                         | `unsent`                                  |
| when to lock, beyond a sign-out (an expiry, a time out) | only on a sign-out                        |
| what unlocks an account, or that nothing is sealed      | it can't: a method or an opt-out is named |
| whether open accounts sync, and with which credentials  | only the active account syncs             |
| which collections are shared, and when to clear them    | none are                                  |

Legation keeps two rules for itself: one account's writes are never sent as another's, and unsent work is deleted only by an explicit call.

## Threat model

Sealing protects a signed-out account from **someone who uses the same browser later**, developer tools included. It cannot protect against:

- **The signed-in user.** Whoever is signed in can run scripts in the console, and so read and change everything their account holds on the device, and send any request it may send. The server must check every push, as it does today; nothing on the client is a security control against its own user. This covers an open account too: anyone at the browser can read it.
- **A script running in the app's own origin**, by injection or a bad dependency, while an account is active or open.
- **The browser, its extensions or the operating system**, if they are compromised.
- **Forensic recovery** of deleted data from the disk.
- **Deletion.** Anyone at the browser can clear its storage, sealed work included.

## Decision

### 1. An account is active, open, locked or gone

| State      | On the device                 | How it gets there                           |
| ---------- | ----------------------------- | ------------------------------------------- |
| **Active** | its replica, shown by the app | sign in, switch to it, or unlock it         |
| **Open**   | its replica, not shown        | switch to another account and keep this one |
| **Locked** | sealed data, and no key to it | sign out, or be replaced                    |
| **Gone**   | nothing                       | an explicit removal, and only that          |

Each account has its own replica, under the prefix `layerNamespaced` derives. An existing replica stays where it is and is listed as its stamped identity's. One `Client` moves between accounts.

**Open accounts can sync too, if the app allows it.** The app then gives a transport per account, with that account's credentials, instead of one for the `Client`. Each syncing account runs its own engine in the same host, under a client group of its own, so a poke or a streamed patch for one never reaches another. An account whose credentials are refused stops syncing alone.

A single session cookie names one user, so an app that wants this needs credentials that can sit side by side:

- **a cookie per account**, each limited by its `Path` to that account's own sync URL, which scripts cannot read and a WebSocket upgrade also carries; or
- **a token per account**, sent as `Authorization: Bearer`, which scripts can read.

The wire does not change: the `IdentityResolver` still resolves one identity from each request (ADR-0035). Background Sync flushes every account that may sync.

### 2. Only a sign-out locks

An expired or revoked session, or a long time offline, does not lock an account. The engine holds its requests, reports that the session has ended, and goes on serving reads and taking writes until the same user signs in again or someone signs out.

So "no session" no longer means "signed out". The app says that a person signed out, and `SignOut.follow` stops adopting `Identity.anonymous` when a session merely disappears.

### 3. A sign-in over another account says what becomes of it

When a different account signs in and the last one never signed out, the caller must state whether it **locks** the last account or **keeps** it open. The argument is required and has no default, at a switch and at boot alike. Leaving a signed-out replica is not such a case: `keepAnonymous` still decides it.

### 4. Data is sealed at sign-out, not as it is written

While an account is active or open its data is plain. An offline reload has to read the replica without asking for anything, so whatever opened it would be on the device, and encrypting earlier would keep nothing from anyone who can use that browser.

A sign-out first tries to send what is unsent, for a short time the app sets. What was sent need not be kept, so a lost key usually costs nothing. The lock then runs in this order:

1. `Paced` journals what it holds, and no further write is taken.
2. The journal, the local rows and the unsent attachments are encrypted.
3. In one atomic batch where the store offers one, the sealed copies are written, the plain ones and the pull cookie are deleted, and the account is marked as locking.
4. The synced rows are deleted, or sealed in batches (decision 5).
5. The wrapping keys (decision 6) are deleted, and the account is marked locked.

Attachments held in another store are sealed before step 3 and their plain files deleted after it. A lock that is interrupted is finished at the next start, before any account is served.

### 5. The app chooses how much a locked account keeps

- `unsent` (the default): the unsent changes, local rows and unsent attachments. Synced rows are pulled again after the next sign-in.
- `everything`: the whole replica. Signing in again is faster. The cost is encrypting it at sign-out and decrypting it on unlocking.

### 6. What unlocks an account is held by its user, not by the server

An **unlock method** gives a 256-bit **wrapping key**. An app offers one or more, and each opens the account by itself:

| Method            | Wrapping key from                            | Protects against                                                                                     | Lost when                                            |
| ----------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| **Passkey**       | the WebAuthn PRF output, through HKDF        | anyone who cannot pass the authenticator's check; on a shared OS login, its PIN may be known to both | the passkey is deleted, or its authenticator is lost |
| **Recovery code** | a random code shown once, through HKDF       | anyone without the code                                                                              | the code is lost                                     |
| **Passphrase**    | PBKDF2, the only password hash in Web Crypto | a casual reader; a weak one can be guessed offline by whoever copies the sealed data                 | it is forgotten                                      |

- A method is set up while the account is active, and used once to unwrap a test value before it counts. Registration alone does not show that a passkey gives a PRF output.
- The wrapping keys are stored with the replica while the account is active or open, so a sign-out needs no prompt and works offline.
- A lock makes a random AES-256-GCM **data key**, seals with it, and stores one copy wrapped by each wrapping key. The wrapping keys are sealed too, then deleted, so opening with one method restores the others.
- Each sealed record has a fresh nonce, and is bound to its account and storage key as additional data. Nobody can add a change to a locked account that its user would then send, as nothing left on the device can seal.
- Unlocking needs no connection. The unsent changes go back to the journal under their own client id, as a quarantine is released today, and are sent once the user has a session again.
- Where the app signs in with a passkey, the same prompt can return the PRF output. The prompt needs a page: a service worker cannot unlock.

**Losing every method loses the unsent work in a locked account.** Nothing in Legation, and nobody on the server, can recover it. So a passkey should not be the only method: the app is warned (`Problems`) when it is. An app that prefers recovery by its server can write a method that fetches the wrapping key; Legation does not ship one.

**Unsent work is never dropped for want of a key.** A lock with unsent work and no working method, or on a page with no `crypto.subtle` (it needs a secure context), fails with a typed error and changes nothing. The app may then offer another method, send first, discard explicitly, or accept plain storage explicitly. An app may also opt out of sealing altogether, and a lock then sets unsent work aside in plain text, as a quarantine does today.

**Support, December 2026.** PRF works with iCloud Keychain on macOS 15 and iOS 18, with Google Password Manager on Android, and with Windows Hello on Windows 11 since its February 2026 update. It does not on Windows 10, and some password managers return nothing. The browser offers no other hardware-backed key a page can encrypt with: a non-extractable `CryptoKey` is not promised to be in hardware and can be used by whoever has the browser, and Device Bound Session Credentials only renew cookies.

### 7. Public rows may be kept once, for everyone

A Node may declare that its rows are shared. They live in one public replica on the device, read beside the active account's own.

- The public replica is filled only by shared pulls (ADR-0032), sent without credentials. The server's policy still decides: a collection it will not share is pulled per account, whatever the Node says.
- While an account has unsent or unpulled writes to a shared collection, it pulls that collection for itself, and its own rows win.
- A lock leaves the public replica alone. It shows the next person what was looked at, so an app can have a sign-out clear it.

## Consequences

- Breaking: `SignOut.follow` needs to be told of a sign-out.
- A session that ends while nobody signs out leaves its data readable on that device. That includes "sign out everywhere", which the device sees as a revoked session. An app that wants otherwise locks the account itself when it is told the session has ended.
- Unsent changes in a locked account are not sent until its user unlocks it on that device and signs in.
- A sign-out can fail, when there is unsent work and nothing to seal it with. An app has to handle that.
- Each account that syncs costs an engine, a connection and its server state.
- The account list shows how many accounts have used the device, by fingerprint.
- Open accounts add up on disk, and a browser may evict the origin's storage, unsent work included, unless it grants persistence.
- The storage layout gains the account list, wrapping keys, sealed records and the public replica, which needs a migration.

## Amendment (2026-12-27): what is built, and one engine for every account

Decisions 1 and 3 are built for a `Client` that owns its engine (`Accounts.open`, then `Client.make({ accounts })`), without sealing: a lock sets unsent work aside in plain text, as a reset does. Tabs that share an engine have them too, from an elected tab or a service worker (`TabAccounts`).

- **The engine stays, and its replica changes.** This replaces the swap of engines first decided here. A switch is a `reset`, so all that ADR-0047 does at one still happens, and what holds the engine (`Paced`, `Undo`, the devtools, a mirror's host) needs no part in it. The store the engine is given reads whichever account's is active, and the transport is renewed for the new account after the move.
- **Not breaking.** A `Client` over one replica behaves as before. `Accounts.switchTo` requires `last`; `Client.reset` takes it as an option, and over several accounts fails, having changed nothing, where it is needed and missing. `Accounts.open` does the same with `AccountUndecided`.
- **The account list is written last.** A switch that fails or is cut short leaves the engine shut, and is made again from the start for any account. Until the list is written, the replica left behind is still the active one.
- **Signed-out writes follow the person who made them.** A first sign-in takes the signed-out replica over in place. Where the account already has a replica, the unsent writes move to it, and the signed-out replica goes on under another client id, so that no sequence of ids is pushed from two places. Its local rows stay with it.
- **A replica from before the list is found**, under the shared prefix or under the one `layerNamespaced` derives.
- **A tab follows the session; it does not choose an account.** Tabs share one session, so `TabAccounts.switchTo` takes only `last` and moves to whoever the app says is signed in. An app that moves without a session change, offline say, has its `identity` answer with the account it chose.
- **One channel per account, and only the active one's is served.** A worker closes it before its engine moves and opens the next one after. An elected tab closes its engine, and the election is held again, so that a tab never hosts for an account it is not on. The other tabs of the last account go on showing what they held, are told (`IdentityChanged`), and have their writes refused until they move.
- **A worker cannot ask.** Where it starts with someone else signed in than the active account, that account stays active and sends nothing until a tab says what becomes of it. A tab that would wait says so in `TabAccounts.undecided`.
- **Background Sync flushes the active account**, and only while it is the signed-in user's (see the last amendment for the others).
- **Attachments are not kept per account.** The queue changes hands at a switch, as at a reset: files not sent are set aside, and the others are fetched again.

## Amendment (2026-12-27): only a sign-out locks

Decision 2 is built.

- **`SignOut.follow` is told of a sign-out** (`Following.signOut`), and tells the other tabs over a `BroadcastChannel`, by fingerprint. A tab acts on it only while the account is its active one. A tab that is closed does not hear it.
- **A missing session holds requests.** `Following.sessionEnded` says so. Pushes and pulls wait, so they go out by themselves once the same user is back. Server reads fail instead, because a query that waits answers nobody, and one that fails answers from the replica.
- **The hosts leave it to the app.** `ElectedHost` and `ServiceWorkerHost` take `guardRequests`, and `identity` goes on answering the last user until someone signs out.
- **One gap is left** (closed by the last amendment). Between the moment a session expires and the moment the app learns of it, a pull is answered as signed out, and the replica is emptied down to its public rows. Unsent writes stay. The client cannot tell such an answer from a right one, since a response does not say who it is for (ADR-0047, "Alternatives").

## Amendment (2026-12-27): a lock seals

Decisions 4 and 6 are built, with two methods: a recovery code and a passphrase (`Unlock`). Sealing the whole replica (decision 5) followed (see the last amendment).

- **The app names its methods or `"none"`.** `Accounts.open({ unlockWith })` has no default.
- **The data key is held while a lock is under way, not a mark alone.** One write to the account list stores the sealed wrapping keys and the wrapped data key, deletes the plain wrapping keys, and keeps the data key itself. The replica is then set aside and its sealed copies replace the plain ones, then the attachments, and the last write to the list deletes the data key. A lock that is cut short therefore finishes at the next start whoever signs in, and one that fails while the app runs can still be given up. Until that last write the account is not locked, and is readable.
- **Each lock has an id and its own records**, under `sealed/{account}/{lock}/`, so an account locked twice before it is opened keeps both. Opening tries the secret on each. What it does not open stays sealed, and the caller is told (`isPartly`).
- **Unlocking is of the active account.** The app switches to it first, and it can be used and synced before it is opened. A local row written since stands over the sealed one.
- **A locked account gets a new client id**, as its sealed changes keep theirs.
- **The signed-out replica is never sealed.** It has no user to hold a key, so what is set aside of it stays plain text.
- **Sending first is for a sign-out only**, and only before the app ends its session. After a switch of user the session may be the next user's.
- **A tab asks the method, and the host does the rest**, so a prompt appears in the tab that asked for it. The key crosses between them on the account's channel.

## Amendment (2026-12-27): the passkey

`Passkey`, in the browser package, is the third method of decision 6.

- **It takes the PRF output of a sign-in, and never of a registration.** That use is the test decision 6 asks for: some authenticators claim PRF at one and not at the other. There is no second prompt to compare the two outputs, as browsers may refuse a prompt that no click asked for.
- **The PRF input is a constant**, so the prompt an app signs in with can give the output before it is known whose account it is. Each passkey answers with its own secret, and the wrapping key is derived with a salt of its own.
- **The user must have been verified.** An authenticator answers with another secret when it did not verify them.
- **The warning is for the methods an app offers**, when it opens the accounts, not for the ones an account has. A user who sets up only a passkey is the app's to remind (`accounts.methods`).

## Amendment (2026-12-27): keeping everything

Decision 5 is built: `Accounts.open({ lockedKeeps: "everything" })`.

- **The rows are copied before the replica is emptied**, 250 to a sealed record, and then a manifest with the pull cookie, its windows and the unpulled tail. Batches without a manifest count for nothing, so a copy cut short is made again. The device holds the rows twice until the lock is done.
- **The rows are only a copy of the server's, so they never stand in the way.** Where they cannot be written (a full disk) the lock goes on without them. Where they do not open, or were kept by another `storeVersion`, they are dropped and pulled again. The unsent work is opened or refused as before.
- **Rows pulled since the lock stand**, as they are newer. Of several locks nobody opened, only the last one's rows are kept.
- **An unlock leaves its data key in the account list until the rows are in place** (`restoring`), so one that is cut short finishes at the next start.

## Amendment (2026-12-27): open accounts sync

The last part of decision 1 is built: `Accounts.open({ syncOpen })`, which gives a connection for each account.

- **The active account keeps the one engine, and each other open account gets one of its own**, over its own replica, client id and client group, in the host that runs the active one. A switch stops the engine of the account it moves to, and waits for it to close, before it moves: a replica has one writer.
- **An account is pulled for the reads it was last pulled for while active.** Nothing subscribes for it, and a pull for no reads would empty it. The reads are kept in its prefix (`reads`), and deleted with its rows when it is locked. Every replica keeps them, with or without `syncOpen`, and any engine with nothing subscribed pulls for them: a worker woken with no page open would otherwise empty the replica. Rows sealed with a locked account carry theirs. An account without them does not sync.
- **`Unauthorized` stops one account**, until the app calls `resume`. Any other failure is retried as the active account's is.
- **A change that names an attachment waits**, and those after it, as the attachment queue is the active account's.
- **Background Sync flushes every account that syncs, and a push may pull each.** These do not depend on who is signed in, since each sends its own credentials. The active account is flushed only while it is the signed-in user's, as before.

## Amendment (2026-12-27): a request says that it is a signed-in user's

This closes the gap between a session's expiry and the moment the app learns of it.

- **`signedIn`, an optional boolean on push, pull and read**, is sent as `true` while the replica's stamp is a user's. The fingerprint is still never sent.
- **The server refuses such a request as `Unauthorized` when its `IdentityResolver` names nobody**, before any middleware or filter runs. Nobody is a missing identity, `shared.anonymousIdentity`, or one whose `principal` is `None`. A server with no resolver cannot tell, so it refuses nothing.
- **The refusal changes nothing on the device**: rows, cookie and unsent writes stay, and the failure is on `syncFailures`. Requests are not held for it, as only the app's session store knows when the user is back.
- **A user's replica makes no shared pulls** (ADR-0032). They are for signed-out readers, so one could only succeed once the session was over.
- **It is additive.** An older server ignores the field and an older client never sends it; either leaves the gap as it was.

A response that says who it is for was turned down again (ADR-0047): the server would have to learn the client's fingerprint.

## Amendment (2026-12-27): public rows are kept once

Decision 7 is built: `Node.make(type, { shared: true })` and `Accounts.open({ shared: { nodes, pull } })`. The public replica is stored under `public/`, beside the accounts' own.

- **Each shared collection is read from one replica at a time**, never merged from two. It is the account's **own** where the account may see other rows than the public, or has written to it, and public otherwise. The store the engine is given picks the replica for each collection, so a view that joins a shared and an account collection is maintained as any other is. A collection that moves between the two reaches the views as a patch.
- **The server says which collections differ for a user.** A policy can let anyone read the published rows of a collection and its author read the drafts too, so being shareable is not enough: read from the public replica, the drafts would be missing with nothing to show for it. A pull names the shared collections it reads (`sharedCollections`), and the answer's `notShared`, an optional field, lists those whose filter gives this user another scope than the public one. Without it, from an older server, every one is the account's own.
- **Such an answer is asked for again, not applied**, when it shows that more collections must be the account's own than the request supposed. The same happens when it confirms a write to a collection the request left out, whose rows would otherwise go back to the public ones for a moment.
- **An account goes back to the public replica once both hold the same rows.** Nothing waits for a time: an edge cache may be older than the write by any amount. A row changed and changed back is the one case this misses, and it then shows the public copy of between the two until the next shared pull.
- **Which collections are own is stored with the pull that settled it**, among its windows, so it agrees with the rows after a restart. An engine from before this passes over the marks.
- **Only the active account's engine pulls the public replica.** An open account that syncs reads its shared collections from there, and pulls only its own.
- **A shared pull that fails costs only the sharing**: the account pulls that collection for itself. So does a named query over one, or an `exists` in its filter, as the server evaluates both for the user.
- **A streamed patch is not applied by a client that reads anything shared.** It pulls instead, as with shared conversations (ADR-0032).
- **`clearedByLock`** has a lock delete the public rows. Unset, they stay and show the next person what was looked at.

ADR-0032's own shared pulls (`sharedPulls`) are a signed-out reader's, into that reader's replica, and are unchanged.

## Open questions

- What the devtools show of shared rows, and of open and locked accounts.

## Alternatives

- **Encrypt as data is written.** It slows every read and write, and protects nothing while the key is on the device.
- **Leave the key on the device as a non-extractable `CryptoKey`.** That stops it being copied, not used.
- **A wrapping key the server releases at sign-in.** Any sign-in would recover the work, but the server's secret would open every locked account and losing it would lose them all, and unlocking would need a connection.
- **Seal to a public key**, so that no secret is stored while signed in. Anyone could then seal a forged change for the account's user to send.
- **Lock when the server says a session has ended.** It covers an expired session on a shared computer, but locks people who did not ask for it.
- **Share only collections whose filter reads nothing of the user**, so that the server need not say. A collection with drafts could then never be shared, though most of its readers see only the public rows.
- **Merge the public and the account's rows of one collection.** A row the public may read and this user may not would have to be hidden, and only the server knows which.
- **Several accounts in one client group.** Pokes and streamed patches are routed by group, so one account's could reach another.

## Later: peer to peer

Not decided here. Two parts carry over: sealed records that a carrier cannot read, and unlock methods the server knows nothing of. What is missing is a signing key per device, and trust, because the server alone decides who may read and write. A device relaying another's changes would need them signed by their author and checked by the server (ADR-0045 ties a client id to the user who pushes), and rows read from a peer would need the server's signature.
