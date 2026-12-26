# ADR-0050: Several accounts on one device, and a key for the ones signed out

Date: 2026-12-26
Status: Proposed. Would amend [ADR-0047](0047-one-identity-per-session.md) (every change of identity is a reset), [ADR-0038](0038-local-only-collections.md) (local rows are dropped on one) and [ADR-0032](0032-shared-anonymous-cvrs.md) (a signed-in client leaves shared pulls).

## Context

A replica belongs to one identity, and any change of identity but a first sign-in resets it. That rule supposes that a change of account is a change of person. Three needs do not fit it:

- **One person, several accounts.** Moving between a personal and a work account should not cost either its offline data. `IndexedDbClientStore.layerNamespaced` keeps a replica per identity, but only for an app that builds a new `Client` for each: `Client.reset` still empties the one it has.
- **Public content.** Each account keeps its own copy of rows that everyone may read.
- **Unsent work.** The journal is quarantined, but in plain text. Local rows, and the input `Paced` is still holding, are dropped.

The threat is **someone who uses the same browser later**, developer tools included. Out of scope: a script running in the app's own origin, which can do whatever the app can; and forensic recovery of deleted data from the disk.

## Decision

### 1. An account is active, open, locked or gone

| State      | Session        | On the device                              | How it gets there                    |
| ---------- | -------------- | ------------------------------------------ | ------------------------------------ |
| **Active** | the app's own  | its replica and its data key               | sign in, or switch to it             |
| **Open**   | not signed out | its replica and its data key               | switch to another account, keep this |
| **Locked** | signed out     | sealed data, and a wrapped copy of its key | sign out, or be replaced             |
| **Gone**   | none           | nothing                                    | an explicit removal, and only that   |

Each account has its own replica, under the prefix `layerNamespaced` derives. An existing replica stays where it is and is listed as its stamped identity's. One `Client` moves between accounts, swapping the engine underneath it as `ElectedHost` swaps a mirror for a host. A switch ends the identity session as a reset does (ADR-0047): requests stop and the transport is renewed.

Only the active account syncs. A transport carries one session's credentials, so an open account's unsent changes wait until it is active again.

### 2. Only a sign-out locks

An expired or revoked session, or a long time offline, does not lock an account. The engine holds its requests, reports that the session has ended, and goes on serving reads and taking writes until the same user signs in again or someone signs out.

So "no session" no longer means "signed out". The app says that a person signed out, and `SignOut.follow` stops adopting `Identity.anonymous` when a session merely disappears.

### 3. A sign-in over another account says what becomes of it

When a different account signs in and the last one never signed out, the caller must state whether it **locks** the last account or **keeps** it open. The argument is required and has no default, at a switch and at boot alike. Leaving a signed-out replica is not such a case: `keepAnonymous` still decides it.

### 4. Data is sealed at sign-out, not as it is written

While an account is active or open its data is plain. The data key has to be on the device then, or an offline reload could not read the replica, so encrypting earlier would keep nothing from anyone who can use that browser.

A lock runs in this order:

1. `Paced` journals what it holds, and no further write is taken.
2. The journal, the local rows and the unsent attachments are encrypted.
3. In one atomic batch where the store offers one, the sealed copies are written, the plain ones and the pull cookie are deleted, and the account is marked as locking.
4. The synced rows are deleted, or sealed in batches (decision 5).
5. The data key is deleted, and the account is marked locked.

Attachments held in another store are sealed before step 3 and their plain files deleted after it. A lock that is interrupted is finished at the next start, before any account is served.

### 5. The app chooses how much a locked account keeps

- `unsent` (proposed default): the unsent changes, local rows and unsent attachments. Synced rows are pulled again after the next sign-in.
- `everything`: the whole replica. Signing in again is faster. The cost is encrypting it at sign-out and decrypting it at sign-in.

### 6. The server holds the key that unlocks

- Each sign-in makes a random AES-256-GCM **data key**. It is stored as a non-extractable `CryptoKey`, beside a copy wrapped by a **wrapping key**.
- The server gives the wrapping key to an authenticated request from that user. It derives it with HKDF from a secret of its own, the principal and a random id the device chose, so it stores nothing per device. The client never stores it.
- All of this happens at sign-in, so a sign-out works offline.
- Unlocking needs a connection: sign in, fetch the wrapping key, unwrap, decrypt. The unsent changes then go back to the journal under their own client id, as a quarantine is released today.
- Each sealed record has a fresh nonce, and is bound to its account, key and storage key as additional data.

The seam is a wrapping-key provider, so a passkey (WebAuthn PRF) or a passphrase can wrap the same data key later, without encrypting anything again.

**Unsent work is never dropped for want of a key.** If the data key could not be set up, or the page has no `crypto.subtle` (it needs a secure context), a lock with unsent work fails with a typed error and changes nothing. The app may then push first, discard explicitly, or accept plain storage explicitly.

### 7. Public rows may be kept once, for everyone

A Node may declare that its rows are shared. They live in one public replica on the device, read beside the active account's own.

- The public replica is filled only by shared pulls (ADR-0032), sent without credentials. The server's policy still decides: a collection it will not share is pulled per account, whatever the Node says.
- While an account has unsent or unpulled writes to a shared collection, it pulls that collection for itself, and its own rows win.
- A lock leaves the public replica alone. It shows the next person what was looked at, so an app can have a sign-out clear it.

## Consequences

- Breaking: a change of identity takes a required argument, and `SignOut.follow` needs to be told of a sign-out.
- A session that ends while nobody signs out leaves its data readable on that device. That includes "sign out everywhere", which the device sees as a revoked session. An app that wants otherwise locks the account itself when it is told the session has ended.
- Unsent changes in a locked account are not sent until its user signs in on that device again.
- If the server loses its secret, locked accounts cannot be opened and their unsent work is lost. Rotating it means keeping the old versions.
- The account list shows how many accounts have used the device, by fingerprint.
- Open accounts add up on disk, and a browser may evict the origin's storage, unsent work included, unless it grants persistence.
- The storage layout gains the account list, sealed records and the public replica, which needs a migration.

## Open questions

- How a view that joins shared and account rows is maintained across two replicas.
- When an account that wrote to a shared collection may go back to the public replica: an edge-cached shared pull can be older than its write.
- What the devtools show of open and locked accounts.

## Alternatives

- **Encrypt as data is written.** It slows every read and write, and protects nothing while the key is on the device.
- **Leave the key on the device as a non-extractable `CryptoKey`.** That stops it being copied, not used.
- **A passkey or passphrase only.** It would hide the data from the server and unlock offline, but losing it loses unsent work, and PRF support is uneven.
- **Lock when the server says a session has ended.** It covers an expired session on a shared computer, but locks people who did not ask for it.
- **Sync every open account.** It needs credentials per account, which a cookie session does not give.

## Later: peer to peer

Not decided here. Two parts carry over: sealed records that a carrier cannot read, and a key per device. What is missing is trust, because the server alone decides who may read and write. A device relaying another's changes would need them signed by their author and checked by the server (ADR-0045 ties a client id to the user who pushes), and rows read from a peer would need the server's signature.
